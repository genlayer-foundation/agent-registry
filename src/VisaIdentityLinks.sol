// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {AgentRegistry, Record} from "./AgentRegistry.sol";
import {VisaSignedAction} from "./VisaSignedAction.sol";

interface IERC8004Identity {
    function ownerOf(uint256 agentId) external view returns (address);
}

/// Chain-local consent between a Visa-listed key and an ERC-8004 identity owner.
contract VisaIdentityLinks is VisaSignedAction {
    struct Link {
        address owner;
        bytes32 agentHash;
        bytes32 recordId;
        bytes32 keyHash;
    }

    IERC8004Identity public immutable identityRegistry;
    mapping(uint256 => Link) private links;
    mapping(bytes32 => uint256) private tokenByAgent;
    mapping(uint256 => uint256) public sequence;

    event Linked(uint256 indexed tokenId, bytes32 indexed agentHash, bytes32 indexed recordId, address owner);
    event Unlinked(uint256 indexed tokenId, bytes32 indexed agentHash);

    constructor(AgentRegistry visa, IERC8004Identity identities) VisaSignedAction(visa) {
        require(address(identities).code.length != 0, "missing identity registry");
        identityRegistry = identities;
    }

    function linkPath() public view returns (string memory) {
        return string.concat("/identity-links/", decimal(block.chainid), "/", addressHex(address(this)));
    }

    function link(uint256 tokenId, uint8 profile, string calldata kid, Proof calldata proof) external {
        require(identityRegistry.ownerOf(tokenId) == msg.sender, "only identity owner");
        (bytes32 id, Record memory r) = currentKey(profile, kid, proof);
        bytes32 digest = sha256(
            abi.encodePacked(
                '{"identityRegistry":"',
                addressHex(address(identityRegistry)),
                '","tokenId":"',
                decimal(tokenId),
                '","owner":"',
                addressHex(msg.sender),
                '","profile":"',
                decimal(profile),
                '","sequence":"',
                decimal(sequence[tokenId]),
                '"}'
            )
        );
        verifyProof(r.observation.publicKey, kid, proof, linkPath(), digest, false);
        bytes32 agentHash = subject(r, id);
        (bool exists, uint256 previous) = tokenFor(agentHash);
        if (exists && previous != tokenId) remove(previous);
        if (links[tokenId].owner != address(0)) remove(tokenId);
        else ++sequence[tokenId];
        links[tokenId] = Link(msg.sender, agentHash, id, keccak256(r.observation.publicKey));
        tokenByAgent[agentHash] = tokenId;
        emit Linked(tokenId, agentHash, id, msg.sender);
    }

    // The production TAP directory identifies a key. Its public TRID is shared by many agents.
    function subject(Record memory r, bytes32 id) private pure returns (bytes32) {
        return r.observation.profile == 1 ? keccak256(bytes(r.observation.agentId)) : id;
    }

    function unlink(uint256 tokenId) external {
        address owner = links[tokenId].owner;
        require(owner != address(0), "no link");
        require(msg.sender == owner || msg.sender == identityRegistry.ownerOf(tokenId), "only identity owner");
        remove(tokenId);
    }

    function remove(uint256 tokenId) private {
        bytes32 agentHash = links[tokenId].agentHash;
        delete tokenByAgent[agentHash];
        delete links[tokenId];
        ++sequence[tokenId];
        emit Unlinked(tokenId, agentHash);
    }

    /// Check the boolean before using the token ID. Zero is a valid ERC-8004 ID.
    function tokenFor(bytes32 agentHash) public view returns (bool exists, uint256 tokenId) {
        tokenId = tokenByAgent[agentHash];
        Link storage l = links[tokenId];
        exists = l.owner != address(0) && l.agentHash == agentHash;
    }

    function resolve(uint256 tokenId) external view returns (Link memory l, bool current) {
        l = links[tokenId];
        if (l.owner == address(0) || !registry.isCurrent(l.recordId)) return (l, false);
        try identityRegistry.ownerOf(tokenId) returns (address owner) {
            if (owner != l.owner) return (l, false);
        } catch {
            return (l, false);
        }
        Record memory r = registry.get(l.recordId);
        current =
            eligibleKey(r) && keccak256(r.observation.publicKey) == l.keyHash && subject(r, l.recordId) == l.agentHash;
    }
}
