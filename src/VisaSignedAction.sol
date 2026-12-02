// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Ed25519} from "../lib/cip8-verifier/src/Ed25519.sol";
import {AgentRegistry, Record} from "./AgentRegistry.sol";

abstract contract VisaSignedAction {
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

    constructor(AgentRegistry registry_) {
        require(address(registry_).code.length > 0, "invalid config");
        registry = registry_;
    }

    function eligibleKey(Record memory r) internal pure virtual returns (bool) {
        if (r.observation.directory != 1) return false;
        bool ed = r.observation.keyType == 1 && r.observation.publicKey.length == 32;
        if (r.observation.profile == 1) return ed && bytes(r.observation.agentId).length != 0;
        return
            r.observation.profile == 2 && (ed || (r.observation.keyType == 2 && r.observation.publicKey.length == 64));
    }

    function currentKey(uint8 profile, string calldata kid, Proof calldata proof)
        internal
        view
        returns (bytes32 id, Record memory r)
    {
        require(bytes(kid).length == 36, "invalid request");
        require(
            proof.created <= block.timestamp + 30 && proof.expires > block.timestamp && proof.expires > proof.created
                && proof.expires - proof.created <= 60,
            "invalid lifetime"
        );
        id = registry.keyId(profile, kid);
        r = registry.get(id);
        require(registry.isCurrent(id) && eligibleKey(r), "ineligible key");
    }

    function verifyProof(
        bytes memory publicKey,
        string calldata kid,
        Proof calldata proof,
        string memory path,
        bytes32 digest,
        bool sandbox
    ) internal {
        bool p256 = publicKey.length == 64;
        string memory algorithm = p256 ? "ecdsa-p256-sha256" : proof.capitalizedAlgorithm ? "Ed25519" : "ed25519";
        bytes memory message = signatureBase(kid, proof, path, digest, algorithm, sandbox);
        if (p256) {
            (bytes32 x, bytes32 y) = abi.decode(publicKey, (bytes32, bytes32));
            // Base Sepolia exposes P-256 verification at the RIP-7212 / EIP-7951 address.
            (bool ok, bytes memory result) =
                address(0x100).staticcall(abi.encode(sha256(message), proof.r, proof.s, x, y));
            require(ok && result.length == 32 && abi.decode(result, (uint256)) == 1, "invalid signature");
        } else {
            bytes32 rawKey = bytes32(publicKey);
            (uint256 x, uint256 y, bool ok) = Ed25519.expand(rawKey);
            require(ok && Ed25519.verify(x, y, uint256(rawKey), proof.r, proof.s, message), "invalid signature");
        }
    }

    function signatureBase(
        string calldata kid,
        Proof calldata proof,
        string memory path,
        bytes32 digest,
        string memory algorithm,
        bool sandbox
    ) private pure returns (bytes memory) {
        return abi.encodePacked(
            '"@method": POST\n"@scheme": https\n"@authority": ',
            AUTHORITY,
            '\n"@path": ',
            path,
            '\n"@query": ?\n"content-digest": sha-256=:',
            base64Word(digest),
            ':\n"accept": */*\n"content-type": application/json\n"signature-agent": "',
            sandbox ? "https://sbx.agenticdirectory.visa.com" : "https://agenticdirectory.visa.com",
            '"',
            '\n"@signature-params": ("@method" "@scheme" "@authority" "@path" "@query" "content-digest" "accept" "content-type" "signature-agent")',
            abi.encodePacked(
                ";created=",
                decimal(proof.created),
                ";expires=",
                decimal(proof.expires),
                ';keyid="',
                kid,
                '";alg="',
                algorithm,
                '";nonce="',
                base64Word(proof.nonce),
                '";tag="agent-browser-auth"'
            )
        );
    }

    function decimal(uint256 value) internal pure returns (string memory) {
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

    function addressHex(address account) internal pure returns (string memory) {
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
}
