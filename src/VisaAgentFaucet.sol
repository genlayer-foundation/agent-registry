// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Ed25519} from "../lib/cip8-verifier/src/Ed25519.sol";
import {AgentRegistry, Record} from "./AgentRegistry.sol";

/// One testnet payout per production Visa CLI agent. Anyone can submit its signed proof.
contract VisaAgentFaucet {
    struct Proof {
        uint64 created;
        uint64 expires;
        bytes32 nonce;
        bool capitalizedAlgorithm;
        bytes32 r;
        bytes32 s;
    }

    // HTTPS audience of the Visa CLI attestation. No web service is needed to redeem it.
    string public constant AUTHORITY = "genlayer-foundation.github.io";
    AgentRegistry public immutable registry;
    uint256 public immutable drip;
    mapping(bytes32 => bool) public claimed;

    event Claimed(bytes32 indexed agentHash, address indexed recipient, bytes32 indexed recordId, uint256 amount);

    constructor(AgentRegistry registry_, uint256 drip_) payable {
        require(address(registry_).code.length > 0 && drip_ > 0, "invalid config");
        registry = registry_;
        drip = drip_;
    }

    function claimPath() public view returns (string memory) {
        return string.concat("/faucets/", decimal(block.chainid), "/", addressHex(address(this)), "/claims");
    }

    function claim(string calldata kid, address payable recipient, Proof calldata proof) external {
        require(recipient != address(0) && bytes(kid).length == 36, "invalid request");
        require(
            proof.created <= block.timestamp + 30 && proof.expires > block.timestamp && proof.expires > proof.created
                && proof.expires - proof.created <= 60,
            "invalid lifetime"
        );
        bytes32 id = registry.keyId(1, kid);
        Record memory r = registry.get(id);
        require(
            registry.isCurrent(id) && r.observation.profile == 1 && r.observation.directory == 1
                && r.observation.keyType == 1 && r.observation.publicKey.length == 32
                && bytes(r.observation.agentId).length != 0,
            "ineligible key"
        );
        bytes32 agentHash = keccak256(bytes(r.observation.agentId));
        require(!claimed[agentHash], "already claimed");

        bytes memory message = signatureBase(kid, recipient, proof);
        require(validSignature(bytes32(r.observation.publicKey), proof, message), "invalid signature");
        claimed[agentHash] = true;
        (bool paid,) = recipient.call{value: drip}("");
        require(paid, "payment failed");
        emit Claimed(agentHash, recipient, id, drip);
    }

    function validSignature(bytes32 rawKey, Proof calldata proof, bytes memory message) private returns (bool) {
        (uint256 x, uint256 y, bool ok) = Ed25519.expand(rawKey);
        return ok && Ed25519.verify(x, y, uint256(rawKey), proof.r, proof.s, message);
    }

    function signatureBase(string calldata kid, address recipient, Proof calldata proof)
        private
        view
        returns (bytes memory)
    {
        bytes32 digest = sha256(abi.encodePacked('{"recipient":"', addressHex(recipient), '"}'));
        return abi.encodePacked(
            '"@method": POST\n"@scheme": https\n"@authority": ',
            AUTHORITY,
            '\n"@path": ',
            claimPath(),
            '\n"@query": ?\n"content-digest": sha-256=:',
            base64Word(digest),
            ':\n"accept": */*\n"content-type": application/json\n"signature-agent": "https://agenticdirectory.visa.com"',
            '\n"@signature-params": ("@method" "@scheme" "@authority" "@path" "@query" "content-digest" "accept" "content-type" "signature-agent")',
            abi.encodePacked(
                ";created=",
                decimal(proof.created),
                ";expires=",
                decimal(proof.expires),
                ';keyid="',
                kid,
                '";alg="',
                proof.capitalizedAlgorithm ? "Ed25519" : "ed25519",
                '";nonce="',
                base64Word(proof.nonce),
                '";tag="agent-browser-auth"'
            )
        );
    }

    function decimal(uint256 value) private pure returns (string memory) {
        uint256 digits = 1;
        for (uint256 n = value; n >= 10; n /= 10) {
            ++digits;
        }
        bytes memory out = new bytes(digits);
        do {
            out[--digits] = bytes1(uint8(48 + value % 10));
            value /= 10;
        } while (digits != 0);
        return string(out);
    }

    function addressHex(address account) private pure returns (string memory) {
        bytes16 alphabet = "0123456789abcdef";
        bytes memory out = new bytes(42);
        out[0] = "0";
        out[1] = "x";
        uint160 n = uint160(account);
        for (uint256 i = 42; i > 2; --i) {
            out[i - 1] = alphabet[n & 15];
            n >>= 4;
        }
        return string(out);
    }

    /// RFC 4648 padded base64 for the two fixed-width fields (SHA-256 and Visa's nonce).
    function base64Word(bytes32 word) private pure returns (string memory) {
        bytes memory alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
        bytes memory out = new bytes(44);
        uint256 bits = uint256(word);
        for (uint256 i; i < 43; ++i) {
            out[i] = alphabet[bits >> 250];
            bits <<= 6;
        }
        out[43] = "=";
        return string(out);
    }

    receive() external payable {}
}
