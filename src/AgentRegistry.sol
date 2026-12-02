// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {IMailbox, IMessageRecipient, toBytes32} from "./Hyperlane.sol";

/// A point-in-time directory observation. keyType: 0 = unlisted, 1 = Ed25519, 2 = P-256.
/// directory: 0 = unspecified, 1 = Visa production, 2 = Visa sandbox.
struct Observation {
    uint8 profile;
    string kid;
    uint64 observedAt;
    uint64 expiresAt;
    uint8 keyType;
    bytes publicKey;
    string agentId;
    uint8 directory;
}

struct Record {
    uint64 revision;
    address verifier;
    Observation observation;
}

abstract contract AgentRegistry {
    address public immutable admin;
    uint64 public immutable maxAge;
    mapping(address => bool) public allowedVerifier;
    mapping(bytes32 => Record) internal records;
    bytes32[] public recordIds;

    event VerifierChanged(address indexed verifier, bool allowed);
    event Updated(bytes32 indexed id, uint64 revision, address indexed verifier);

    constructor(address admin_, uint64 maxAge_) {
        require(admin_ != address(0), "invalid config");
        admin = admin_;
        maxAge = maxAge_;
    }

    modifier onlyAdmin() {
        require(msg.sender == admin, "only admin");
        _;
    }

    function setVerifier(address verifier, bool allowed) external onlyAdmin {
        require(verifier != address(0), "zero verifier");
        allowedVerifier[verifier] = allowed;
        emit VerifierChanged(verifier, allowed);
    }

    function keyId(uint8 profile, string memory kid) public pure returns (bytes32) {
        return keccak256(abi.encode(profile, kid));
    }

    function get(bytes32 id) external view returns (Record memory) {
        return records[id];
    }

    function recordCount() external view returns (uint256) {
        return recordIds.length;
    }

    function isCurrent(bytes32 id) external view returns (bool) {
        Record storage r = records[id];
        Observation storage o = r.observation;
        return allowedVerifier[r.verifier] && o.keyType != 0 && o.observedAt <= block.timestamp
            && (maxAge == 0 || block.timestamp < uint256(o.observedAt) + maxAge)
            && (o.expiresAt == 0 || block.timestamp < o.expiresAt);
    }
}

contract GenLayerAgentRegistry is AgentRegistry {
    IMailbox public immutable mailbox;
    mapping(uint32 => bytes32) public mirror;
    mapping(address => uint256) public refunds;

    event RouteChanged(uint32 indexed domain, bytes32 recipient);
    event Dispatched(bytes32 indexed id, uint32 indexed domain, uint64 revision, bytes32 messageId);
    event DispatchDeferred(bytes32 indexed id, uint32 indexed domain, uint64 revision);

    constructor(address admin_, uint64 maxAge_, IMailbox mailbox_) AgentRegistry(admin_, maxAge_) {
        mailbox = mailbox_;
    }

    function setMirror(uint32 domain, address recipient) external onlyAdmin {
        require(domain != 0, "zero means local");
        mirror[domain] = toBytes32(recipient);
        emit RouteChanged(domain, mirror[domain]);
    }

    /// The finalized GenVM callback originates from the verifier's own ghost address.
    function publish(bytes calldata encoded, uint32 domain, address refundTo) external payable {
        require(allowedVerifier[msg.sender], "unknown verifier");
        require(refundTo != address(0), "zero refund address");
        Observation memory o = abi.decode(encoded, (Observation));
        bytes32 id = keyId(o.profile, o.kid);
        require(o.observedAt > 0 && o.observedAt <= block.timestamp, "bad observation time");
        Record storage r = records[id];
        // Requests can finalize in reverse order, including across verifier migrations.
        // On a time tie prefer an absent key. A later observation may restore it.
        if (
            o.observedAt > r.observation.observedAt
                || (o.observedAt == r.observation.observedAt && o.keyType == 0 && r.observation.keyType != 0)
        ) {
            if (r.revision == 0) recordIds.push(id);
            ++r.revision;
            r.verifier = msg.sender;
            r.observation = o;
            emit Updated(id, r.revision, msg.sender);
        }
        if (domain == 0) {
            refunds[refundTo] += msg.value;
            return;
        }
        // Isolate fee and transport failures so a completed local lookup stays available.
        try this.relay{value: msg.value}(id, domain, refundTo) {}
        catch {
            refunds[refundTo] += msg.value;
            emit DispatchDeferred(id, domain, r.revision);
        }
    }

    function quote(bytes32 id, uint32 domain) external view returns (uint256) {
        (bytes32 recipient, bytes memory body) = _message(id, domain);
        return mailbox.quoteDispatch(domain, recipient, body);
    }

    /// Anyone may relay the latest stored record, including an unlisting.
    function relay(bytes32 id, uint32 domain, address refundTo) external payable {
        require(refundTo != address(0), "zero refund address");
        (bytes32 recipient, bytes memory body) = _message(id, domain);
        uint256 fee = mailbox.quoteDispatch(domain, recipient, body);
        require(msg.value >= fee, "insufficient relay fee");
        refunds[refundTo] += msg.value - fee;
        bytes32 messageId = mailbox.dispatch{value: fee}(domain, recipient, body);
        emit Dispatched(id, domain, records[id].revision, messageId);
    }

    function _message(bytes32 id, uint32 domain) private view returns (bytes32 recipient, bytes memory body) {
        recipient = mirror[domain];
        require(recipient != bytes32(0), "route unavailable");
        Record storage r = records[id];
        require(r.revision != 0 && allowedVerifier[r.verifier], "record unavailable");
        body = abi.encode(r);
    }

    function withdrawRefund(address payable to) external {
        require(to != address(0), "zero recipient");
        uint256 amount = refunds[msg.sender];
        refunds[msg.sender] = 0;
        (bool ok,) = to.call{value: amount}("");
        require(ok, "refund failed");
    }
}

contract RemoteAgentRegistry is AgentRegistry, IMessageRecipient {
    address public immutable mailbox;
    uint32 public immutable originDomain;
    bytes32 public immutable originRegistry;

    constructor(address admin_, uint64 maxAge_, address mailbox_, uint32 domain_, address registry_)
        AgentRegistry(admin_, maxAge_)
    {
        require(mailbox_ != address(0) && registry_ != address(0) && domain_ != 0, "invalid route");
        mailbox = mailbox_;
        originDomain = domain_;
        originRegistry = toBytes32(registry_);
    }

    function handle(uint32 origin, bytes32 sender, bytes calldata body) external payable {
        require(msg.sender == mailbox && origin == originDomain && sender == originRegistry, "unknown origin");
        Record memory r = abi.decode(body, (Record));
        require(allowedVerifier[r.verifier], "unknown verifier");
        bytes32 id = keyId(r.observation.profile, r.observation.kid);
        if (r.revision <= records[id].revision) return;
        if (records[id].revision == 0) recordIds.push(id);
        records[id] = r;
        emit Updated(id, r.revision, r.verifier);
    }
}

/// Use on routes whose validator set differs from the destination mailbox default.
contract RemoteAgentRegistryWithISM is RemoteAgentRegistry {
    address public immutable interchainSecurityModule;

    constructor(address admin_, uint64 maxAge_, address mailbox_, uint32 domain_, address registry_, address ism_)
        RemoteAgentRegistry(admin_, maxAge_, mailbox_, domain_, registry_)
    {
        require(ism_.code.length != 0, "missing security module");
        interchainSecurityModule = ism_;
    }
}
