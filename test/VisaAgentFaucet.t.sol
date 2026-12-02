// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {GenLayerAgentRegistry, Observation} from "../src/AgentRegistry.sol";
import {IMailbox} from "../src/Hyperlane.sol";
import {VisaAgentFaucet} from "../src/VisaAgentFaucet.sol";
import {Vm} from "./AgentRegistry.t.sol";

contract VisaAgentFaucetTest {
    Vm constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));
    GenLayerAgentRegistry registry;
    VisaAgentFaucet faucet;
    bytes32 constant AGENT = keccak256("agent");
    bytes32 constant KEY = bytes32(uint256(42));
    address payable constant TO = payable(address(0xBEEF));

    function setUp() external {
        vm.warp(1000);
        registry = new GenLayerAgentRegistry(address(this), 100, IMailbox(address(0)));
        registry.setVerifier(address(this), true);
        faucet = new VisaAgentFaucet(registry, address(this), 10);
        vm.deal(address(faucet), 100);
    }

    function observe(string memory kid, bytes32 key, uint8 directory) internal returns (bytes32) {
        Observation memory o =
            Observation(1, kid, uint64(block.timestamp), 0, 1, abi.encodePacked(key), "agent", directory);
        registry.publish(abi.encode(o), 0, address(this));
        return registry.keyId(1, kid);
    }

    function claim(bytes32 id) internal {
        faucet.claim(id, keccak256(abi.encodePacked(KEY)), AGENT, TO, 1050);
    }

    function testOnlyIssuerCanClaimAndAliasCannotDoubleClaim() external {
        bytes32 id = observe("uuid", KEY, 1);
        bytes32 aliasId = observe("thumbprint", KEY, 1);
        vm.expectRevert("invalid grant");
        vm.prank(address(0xabc));
        claim(id);
        claim(id);
        vm.expectRevert("invalid or used agent");
        claim(aliasId);
        require(TO.balance == 10);
    }

    function testChangedKeyAndUntrustedDirectoryRefused() external {
        bytes32 id = observe("uuid", KEY, 2);
        vm.expectRevert("ineligible key");
        claim(id);
        vm.warp(1001);
        observe("uuid", bytes32(uint256(43)), 1);
        vm.expectRevert("ineligible key");
        claim(id);
        require(registry.recordCount() == 1 && registry.recordIds(0) == id);
    }

    function testExpiredRequestAndDisabledVerifierRefused() external {
        bytes32 id = observe("uuid", KEY, 1);
        registry.setVerifier(address(this), false);
        vm.expectRevert("ineligible key");
        claim(id);
        registry.setVerifier(address(this), true);
        vm.warp(1051);
        vm.expectRevert("invalid grant");
        claim(id);
        vm.warp(1100);
        vm.expectRevert("ineligible key");
        faucet.claim(id, keccak256(abi.encodePacked(KEY)), AGENT, TO, 1150);
    }

    function testInsufficientFaucetBalanceAllowsRetry() external {
        bytes32 id = observe("uuid", KEY, 1);
        vm.deal(address(faucet), 0);
        vm.expectRevert("payment failed");
        claim(id);
        require(!faucet.claimed(AGENT));
        vm.deal(address(faucet), 10);
        claim(id);
        require(faucet.claimed(AGENT));
    }
}
