// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {AgentRegistry, Record} from "./AgentRegistry.sol";

/// Statements are issued by msg.sender, independently of Visa. Consumers select the issuers they trust.
contract VisaIssuerClaims {
    struct Attestation {
        bytes32 keyHash;
        bytes32 subject;
        uint64 expiresAt;
    }

    bytes32 public constant CARD_VERIFIED = keccak256("CARD_VERIFIED");
    AgentRegistry public immutable registry;
    mapping(address issuer => mapping(bytes32 recordId => mapping(bytes32 claimType => Attestation))) public claims;

    event Attested(
        address indexed issuer,
        bytes32 indexed recordId,
        bytes32 indexed claimType,
        bytes32 keyHash,
        bytes32 subject,
        uint64 expiresAt
    );
    event Revoked(address indexed issuer, bytes32 indexed recordId, bytes32 indexed claimType);

    constructor(AgentRegistry registry_) {
        require(address(registry_).code.length > 0, "missing registry");
        registry = registry_;
    }

    /// The caller checks the subject and key offchain. expectedKeyHash protects against a rotation before inclusion.
    function attest(bytes32 recordId, bytes32 expectedKeyHash, bytes32 claimType, bytes32 subject, uint64 expiresAt)
        external
    {
        require(claimType != 0 && subject != 0 && expiresAt > block.timestamp, "invalid attestation");
        Record memory r = registry.get(recordId);
        require(
            registry.isCurrent(recordId) && r.observation.profile == 2 && r.observation.directory == 1,
            "production directory required"
        );
        require(expectedKeyHash == keccak256(r.observation.publicKey), "key changed");
        claims[msg.sender][recordId][claimType] = Attestation(expectedKeyHash, subject, expiresAt);
        emit Attested(msg.sender, recordId, claimType, expectedKeyHash, subject, expiresAt);
    }

    function revoke(bytes32 recordId, bytes32 claimType) external {
        delete claims[msg.sender][recordId][claimType];
        emit Revoked(msg.sender, recordId, claimType);
    }

    function resolve(address issuer, bytes32 recordId, bytes32 claimType)
        public
        view
        returns (Attestation memory a, bool current)
    {
        a = claims[issuer][recordId][claimType];
        if (a.expiresAt <= block.timestamp || !registry.isCurrent(recordId)) return (a, false);
        Record memory r = registry.get(recordId);
        current = r.observation.profile == 2 && r.observation.directory == 1
            && a.keyHash == keccak256(r.observation.publicKey);
    }
}
