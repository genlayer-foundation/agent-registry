// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {GenLayerAgentRegistry, Observation} from "../src/AgentRegistry.sol";
import {IMailbox} from "../src/Hyperlane.sol";
import {VisaSignedAction} from "../src/VisaSignedAction.sol";
import {VisaAgentFaucet, VisaFaucet} from "../src/VisaAgentFaucet.sol";
import {Vm} from "./AgentRegistry.t.sol";
import {GenTokenFixture} from "./GenTokenFixture.sol";

interface FaucetVm is Vm {
    function etch(address target, bytes calldata code) external;
    function chainId(uint256 id) external;
}

contract VisaAgentFaucetTest {
    FaucetVm constant vm = FaucetVm(address(uint160(uint256(keccak256("hevm cheat code")))));
    GenLayerAgentRegistry registry;
    VisaAgentFaucet faucet;
    string constant KID = "11111111-2222-4333-8444-555555555555";
    address payable constant TO = payable(address(0xBEEF));
    // Independent Node/OpenSSL fixture for TAP POST, chain 84532, faucet 0xface, recipient 0xbeef.
    bytes32 constant KEY = 0x6661123024f55afcf109661d4ccbeb2c262f2d5ec4909a0024421bce24df4bbd;
    bytes32 constant R = 0x0b1d26b0a1a74d1e939ebcd477a72a0ee11ac678c1b4cd0fcbc4852ca8c1a889;
    bytes32 constant S = 0xe9dbde96aa3e540c85cb99209a41838e4f055e5aed56b9473fe1b1dd9f3c560e;

    function setUp() external {
        vm.chainId(84532);
        vm.warp(1000);
        registry = new GenLayerAgentRegistry(address(this), 100, IMailbox(address(0)));
        registry.setVerifier(address(this), true);
        VisaAgentFaucet implementation = new VisaAgentFaucet(registry, 10, VisaFaucet(payable(address(0))), address(0));
        faucet = VisaAgentFaucet(payable(address(0xFACE)));
        vm.etch(address(faucet), address(implementation).code);
        vm.deal(address(faucet), 100);
        observe(KID, KEY, 1);
    }

    function observe(string memory kid, bytes32 key, uint8 directory) internal {
        Observation memory o =
            Observation(1, kid, uint64(block.timestamp), 0, 1, abi.encodePacked(key), "agent", directory);
        registry.publish(abi.encode(o), 0, address(this));
    }

    function proof() internal pure returns (VisaSignedAction.Proof memory) {
        return VisaSignedAction.Proof(1000, 1050, bytes32(uint256(5)), false, R, S);
    }

    function testPermissionlessClaimPaysSignedRecipientOnceAcrossKeys() external {
        vm.prank(address(0xCA11));
        faucet.claim(KID, TO, proof());
        require(TO.balance == 10 && address(faucet).balance == 90);
        vm.expectRevert("already claimed");
        faucet.claim(KID, TO, proof());
        string memory aliasKid = "aaaaaaaa-2222-4333-8444-555555555555";
        observe(aliasKid, KEY, 1);
        vm.expectRevert("already claimed");
        faucet.claim(aliasKid, TO, proof());
    }

    function testReplacementSeesPriorClaim() external {
        VisaAgentFaucet replacement = new VisaAgentFaucet(registry, 10, faucet, address(0));
        bytes32 subject = keccak256(bytes("agent"));
        require(!replacement.claimed(subject));
        faucet.claim(KID, TO, proof());
        require(replacement.claimed(subject));
        vm.expectRevert("already claimed");
        replacement.claim(KID, TO, proof());
    }

    function testTokenPayoutChecksFundingAndAllowsRetry() external {
        GenTokenFixture token = new GenTokenFixture(10);
        VisaAgentFaucet implementation =
            new VisaAgentFaucet(registry, 10, VisaFaucet(payable(address(0))), address(token));
        vm.etch(address(faucet), address(implementation).code);
        (bool paid,) = address(faucet).call(abi.encodeCall(faucet.claim, (KID, TO, proof())));
        require(!paid && !faucet.claimed(keccak256("agent")));
        uint256 nativeBefore = TO.balance;
        token.transfer(address(faucet), 10);
        faucet.claim(KID, TO, proof());
        require(token.balanceOf(TO) == 10 && TO.balance == nativeBefore && faucet.claimed(keccak256("agent")));
    }

    function testRecipientAndDomainAreSigned() external {
        vm.expectRevert("invalid signature");
        faucet.claim(KID, payable(address(this)), proof());
        vm.etch(address(0xABCD), address(faucet).code);
        vm.expectRevert("invalid signature");
        VisaAgentFaucet(payable(address(0xABCD))).claim(KID, TO, proof());
        vm.chainId(31337);
        vm.expectRevert("invalid signature");
        faucet.claim(KID, TO, proof());
    }

    function testNonceAndLifetimeAreSignedAndChecked() external {
        VisaSignedAction.Proof memory edited = proof();
        edited.nonce = bytes32(uint256(6));
        vm.expectRevert("invalid signature");
        faucet.claim(KID, TO, edited);
        edited = proof();
        ++edited.expires;
        vm.expectRevert("invalid signature");
        faucet.claim(KID, TO, edited);
        vm.warp(1050);
        vm.expectRevert("invalid lifetime");
        faucet.claim(KID, TO, proof());
        vm.warp(900);
        vm.expectRevert("invalid lifetime");
        faucet.claim(KID, TO, proof());
    }

    function testRotatedAndRevokedKeysAreRefused() external {
        vm.warp(1001);
        // RFC 8032 test vector 1, a different valid Ed25519 public key.
        observe(KID, 0xd75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a, 1);
        vm.expectRevert("invalid signature");
        faucet.claim(KID, TO, proof());
        registry.setVerifier(address(this), false);
        vm.expectRevert("ineligible key");
        faucet.claim(KID, TO, proof());
    }

    function testSandboxAndSmallOrderKeysCannotClaim() external {
        vm.warp(1001);
        observe(KID, KEY, 2);
        vm.expectRevert("ineligible key");
        faucet.claim(KID, TO, proof());
        vm.warp(1002);
        observe(KID, bytes32(uint256(1) << 248), 1);
        vm.expectRevert("invalid signature");
        faucet.claim(KID, TO, proof());
    }

    function testNoncanonicalScalarRejected() external {
        VisaSignedAction.Proof memory edited = proof();
        edited.s = bytes32(type(uint256).max);
        vm.expectRevert("invalid signature");
        faucet.claim(KID, TO, edited);
    }

    function testInsufficientFaucetBalanceAllowsRetry() external {
        vm.deal(address(faucet), 0);
        vm.expectRevert("payment failed");
        faucet.claim(KID, TO, proof());
        require(!faucet.claimed(keccak256("agent")));
        vm.deal(address(faucet), 10);
        faucet.claim(KID, TO, proof());
        require(faucet.claimed(keccak256("agent")));
    }
}
