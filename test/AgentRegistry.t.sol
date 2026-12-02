// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {GenLayerAgentRegistry, RemoteAgentRegistry, Observation, Record} from "../src/AgentRegistry.sol";
import {IMailbox, toBytes32} from "../src/Hyperlane.sol";

interface Vm {
    function prank(address sender) external;
    function warp(uint256 time) external;
    function expectRevert(bytes calldata reason) external;
    function deal(address who, uint256 amount) external;
}

contract MailboxFixture is IMailbox {
    bytes public body;
    bytes32 public sender;
    uint32 public domain;
    bytes32 public recipient;
    uint256 public constant FEE = 7;

    function dispatch(uint32 dest, bytes32 to, bytes calldata data) external payable returns (bytes32) {
        require(msg.value == FEE);
        sender = toBytes32(msg.sender);
        domain = dest;
        recipient = to;
        body = data;
        return keccak256(data);
    }

    function quoteDispatch(uint32, bytes32, bytes calldata) external pure returns (uint256) {
        return FEE;
    }

    function deliver(RemoteAgentRegistry target, uint32 origin, bytes32 from, bytes memory data) external {
        target.handle(origin, from, data);
    }
}

contract AgentRegistryTest {
    Vm constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));
    address constant BRADBURY = address(0xB);
    address constant CLARKE = address(0xC);
    uint32 constant ORIGIN = 123;
    uint32 constant TEMPO = 456; // fixture domain
    uint64 constant START = 1_800_000_000;
    uint64 constant MAX_AGE = 3 hours;
    string constant KID = "11111111-2222-4333-8444-555555555555";
    GenLayerAgentRegistry source;
    RemoteAgentRegistry target;
    MailboxFixture outbound;
    MailboxFixture inbound;
    bytes32 id;

    function setUp() external {
        vm.warp(START);
        vm.deal(BRADBURY, 1 ether);
        vm.deal(CLARKE, 1 ether);
        outbound = new MailboxFixture();
        inbound = new MailboxFixture();
        source = new GenLayerAgentRegistry(address(this), MAX_AGE, outbound);
        target = new RemoteAgentRegistry(address(this), MAX_AGE, address(inbound), ORIGIN, address(source));
        source.setVerifier(BRADBURY, true);
        target.setVerifier(BRADBURY, true);
        source.setMirror(TEMPO, address(target));
        id = source.keyId(1, KID);
    }

    function publish(address writer, uint64 observedAt, bool active, uint32 domain, uint256 budget) private {
        bytes memory key = active ? abi.encodePacked(bytes32(uint256(5))) : bytes("");
        Observation memory o = Observation(1, KID, observedAt, observedAt + 2 hours, active ? 1 : 0, key, "agent", 1);
        vm.prank(writer);
        source.publish{value: budget}(abi.encode(o), domain, address(this));
    }

    function deliver(bytes memory body) private {
        inbound.deliver(target, ORIGIN, outbound.sender(), body);
    }

    function testCanonicalOnly() external {
        publish(BRADBURY, START, true, 0, 0);
        require(source.isCurrent(id) && !target.isCurrent(id));
        require(outbound.domain() == 0);
        require(!source.isCurrent(source.keyId(2, KID)));
    }

    function testOneRequestMirrorsKeyAndCreditsExcess() external {
        publish(BRADBURY, START, true, TEMPO, 10);
        require(outbound.domain() == TEMPO && outbound.recipient() == toBytes32(address(target)));
        deliver(outbound.body());
        Record memory r = target.get(id);
        require(target.isCurrent(id) && r.revision == 1 && r.verifier == BRADBURY);
        require(keccak256(r.observation.publicKey) == keccak256(abi.encodePacked(bytes32(uint256(5)))));
        require(source.refunds(address(this)) == 3 && address(outbound).balance == 7);
        uint256 beforeBalance = address(this).balance;
        source.withdrawRefund(payable(address(this)));
        require(address(this).balance == beforeBalance + 3 && source.refunds(address(this)) == 0);
    }

    function testFeeShortfallKeepsLocalRecordAndAnyoneCanRetry() external {
        publish(BRADBURY, START, true, TEMPO, 2);
        require(source.isCurrent(id) && !target.isCurrent(id));
        require(source.refunds(address(this)) == 2 && outbound.body().length == 0);
        source.relay{value: source.quote(id, TEMPO)}(id, TEMPO, address(this));
        deliver(outbound.body());
        require(target.isCurrent(id));
    }

    function testWrongDomainAndMissingRouteLeaveLocalRecord() external {
        publish(BRADBURY, START, true, TEMPO + 1, 7);
        require(source.isCurrent(id) && source.refunds(address(this)) == 7);
        require(outbound.body().length == 0);
        source.setMirror(TEMPO, address(0));
        vm.expectRevert("route unavailable");
        source.relay(id, TEMPO, address(this));
    }

    function testAuthenticatesBothHopsAndAdmin() external {
        vm.expectRevert("unknown verifier");
        publish(address(this), START, true, TEMPO, 0);
        vm.expectRevert("only admin");
        vm.prank(address(0xABC));
        source.setVerifier(CLARKE, true);
        vm.expectRevert("only admin");
        vm.prank(address(0xABC));
        target.setVerifier(CLARKE, true);
        publish(BRADBURY, START, true, TEMPO, 7);
        bytes memory body = outbound.body();
        bytes32 sender = toBytes32(address(source));
        vm.expectRevert("unknown origin");
        target.handle(ORIGIN, sender, body);
        vm.expectRevert("unknown origin");
        inbound.deliver(target, ORIGIN + 1, sender, body);
        vm.expectRevert("unknown origin");
        inbound.deliver(target, ORIGIN, toBytes32(BRADBURY), body);
        target.setVerifier(BRADBURY, false);
        vm.expectRevert("unknown verifier");
        inbound.deliver(target, ORIGIN, sender, body);
    }

    function testMigrationAndOutOfOrderDelivery() external {
        publish(BRADBURY, START, true, TEMPO, 7);
        bytes memory early = outbound.body();
        source.setVerifier(CLARKE, true);
        target.setVerifier(CLARKE, true);
        vm.warp(START + 10);
        publish(CLARKE, START + 10, false, TEMPO, 7);
        bytes memory later = outbound.body();
        deliver(later);
        deliver(early);
        deliver(later);
        require(target.get(id).revision == 2 && !target.isCurrent(id));
        require(target.recordCount() == 1 && target.recordIds(0) == id);
        publish(BRADBURY, START + 1, true, 0, 0);
        require(source.get(id).revision == 2 && !source.isCurrent(id));
        source.setVerifier(BRADBURY, false);
        target.setVerifier(BRADBURY, false);
        vm.expectRevert("unknown verifier");
        inbound.deliver(target, ORIGIN, toBytes32(address(source)), early);
        vm.warp(START + 12);
        publish(CLARKE, START + 12, true, TEMPO, 7);
        deliver(outbound.body());
        require(target.get(id).verifier == CLARKE && target.isCurrent(id));
    }

    function testUnlistingWinsSameSecond() external {
        publish(BRADBURY, START, true, TEMPO, 7);
        publish(BRADBURY, START, false, TEMPO, 7);
        publish(BRADBURY, START, true, TEMPO, 7);
        deliver(outbound.body());
        require(target.get(id).revision == 2 && !target.isCurrent(id));
    }

    function testDelayedDeliveryCannotExtendLifetime() external {
        publish(BRADBURY, START, true, TEMPO, 7);
        vm.warp(START + 2 hours);
        deliver(outbound.body());
        require(!source.isCurrent(id) && !target.isCurrent(id));
    }

    function testUnboundedUpstreamExpiryStillLimitedByMaxAge() external {
        Observation memory o = Observation(1, KID, START, 0, 1, new bytes(32), "agent", 1);
        vm.prank(BRADBURY);
        source.publish{value: 7}(abi.encode(o), TEMPO, address(this));
        deliver(outbound.body());
        vm.warp(START + MAX_AGE);
        require(!source.isCurrent(id) && !target.isCurrent(id));
    }

    function testOpenListingSurvivesAWeekUntilAChallengeAndHonorsIssuerExpiry() external {
        source = new GenLayerAgentRegistry(address(this), 0, outbound);
        target = new RemoteAgentRegistry(address(this), 0, address(inbound), ORIGIN, address(source));
        source.setVerifier(BRADBURY, true);
        target.setVerifier(BRADBURY, true);
        source.setMirror(TEMPO, address(target));
        Observation memory o = Observation(1, KID, START, 0, 1, new bytes(32), "agent", 1);
        vm.prank(BRADBURY);
        source.publish{value: 7}(abi.encode(o), TEMPO, address(this));
        bytes memory original = outbound.body();
        deliver(original);
        uint64 weekLater = START + 7 days;
        vm.warp(weekLater);
        require(source.isCurrent(id) && target.isCurrent(id));
        publish(BRADBURY, weekLater, false, TEMPO, 7);
        require(!source.isCurrent(id) && target.isCurrent(id));
        deliver(outbound.body());
        deliver(original);
        require(!source.isCurrent(id) && !target.isCurrent(id));
        vm.warp(weekLater + 1);
        publish(BRADBURY, weekLater + 1, true, TEMPO, 7);
        deliver(outbound.body());
        require(source.isCurrent(id) && target.isCurrent(id));
        vm.warp(weekLater + 1 + 2 hours);
        require(!source.isCurrent(id) && !target.isCurrent(id));
    }

    receive() external payable {}
}
