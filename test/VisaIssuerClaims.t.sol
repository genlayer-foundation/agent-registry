// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {GenLayerAgentRegistry, Observation} from "../src/AgentRegistry.sol";
import {VisaIssuerClaims} from "../src/VisaIssuerClaims.sol";
import {VisaCardFaucet} from "../src/VisaCardFaucet.sol";
import {VisaFaucet} from "../src/VisaAgentFaucet.sol";
import {VisaSignedAction} from "../src/VisaSignedAction.sol";
import {IMailbox} from "../src/Hyperlane.sol";
import {FaucetVm} from "./VisaAgentFaucet.t.sol";

contract VisaIssuerClaimsTest {
    FaucetVm constant vm = FaucetVm(address(uint160(uint256(keccak256("hevm cheat code")))));
    GenLayerAgentRegistry registry;
    VisaIssuerClaims claims;
    VisaCardFaucet faucet;
    string constant KID = "11111111-2222-4333-8444-555555555555";
    bytes32 constant KEY = 0x6661123024f55afcf109661d4ccbeb2c262f2d5ec4909a0024421bce24df4bbd;
    bytes32 constant SUBJECT = keccak256("issuer-private subject identifier");
    address constant ISSUER = address(0x1234);
    address payable constant RECIPIENT = payable(address(0xBEEF));
    bytes32 id;
    bytes32 kind;

    function observe(uint8 profile, bytes32 key, uint8 directory) internal {
        registry.publish(
            abi.encode(
                Observation(profile, KID, uint64(block.timestamp), 2000, 1, abi.encodePacked(key), "", directory)
            ),
            0,
            address(this)
        );
    }

    function setUp() external {
        vm.chainId(84532);
        vm.warp(1000);
        registry = new GenLayerAgentRegistry(address(this), 0, IMailbox(address(0)));
        registry.setVerifier(address(this), true);
        observe(2, KEY, 1);
        id = registry.keyId(2, KID);
        claims = new VisaIssuerClaims(registry);
        kind = claims.CARD_VERIFIED();
        VisaCardFaucet implementation =
            new VisaCardFaucet(registry, 10 ether, VisaFaucet(payable(address(0))), address(0), claims);
        faucet = VisaCardFaucet(payable(address(0xFACE)));
        vm.etch(address(faucet), address(implementation).code);
        vm.deal(address(faucet), 20 ether);
    }

    function attest() internal {
        vm.prank(ISSUER);
        claims.attest(id, keccak256(abi.encodePacked(KEY)), kind, SUBJECT, 1040);
    }

    function proof() internal pure returns (VisaSignedAction.Proof memory) {
        return VisaSignedAction.Proof(
            1000,
            1050,
            bytes32(uint256(5)),
            false,
            0x0b1d26b0a1a74d1e939ebcd477a72a0ee11ac678c1b4cd0fcbc4852ca8c1a889,
            0xe9dbde96aa3e540c85cb99209a41838e4f055e5aed56b9473fe1b1dd9f3c560e
        );
    }

    function testIssuerControlsOnlyOwnNamespaceAndFaucetSelectsTrust() external {
        attest();
        claims.revoke(id, kind);
        (, bool current) = claims.resolve(ISSUER, id, kind);
        require(current);
        vm.expectRevert("untrusted issuer");
        faucet.claimWithIssuer(ISSUER, KID, RECIPIENT, proof());
        vm.expectRevert("invalid issuer policy");
        vm.prank(ISSUER);
        faucet.setTrustedIssuer(ISSUER, true);
        faucet.setTrustedIssuer(ISSUER, true);
        faucet.claimWithIssuer(ISSUER, KID, RECIPIENT, proof());
        require(RECIPIENT.balance == 10 ether);
        vm.expectRevert("already claimed");
        faucet.claimWithIssuer(ISSUER, KID, RECIPIENT, proof());
        vm.prank(address(0x2345));
        claims.attest(id, keccak256(abi.encodePacked(KEY)), kind, SUBJECT, 1040);
        faucet.setTrustedIssuer(address(0x2345), true);
        vm.expectRevert("already claimed");
        faucet.claimWithIssuer(address(0x2345), KID, RECIPIENT, proof());
        faucet.setTrustedIssuer(ISSUER, false);
        require(!faucet.trustsIssuer(ISSUER));
        require(faucet.trustedIssuers().length == 1 && faucet.trustsIssuer(address(0x2345)));
    }

    function testExpiryRevocationRotationAndSandbox() external {
        attest();
        vm.warp(1040);
        (, bool current) = claims.resolve(ISSUER, id, kind);
        require(!current);
        vm.warp(1001);
        vm.prank(ISSUER);
        claims.revoke(id, kind);
        (, current) = claims.resolve(ISSUER, id, kind);
        require(!current);
        attest();
        observe(2, bytes32(uint256(1)), 1);
        (, current) = claims.resolve(ISSUER, id, kind);
        require(!current);
        vm.expectRevert("key changed");
        attest();
        observe(3, KEY, 2);
        bytes32 sandbox = registry.keyId(3, KID);
        vm.expectRevert("production directory required");
        claims.attest(sandbox, keccak256(abi.encodePacked(KEY)), kind, SUBJECT, 1040);
    }
}
