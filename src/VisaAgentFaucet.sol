// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {AgentRegistry, Record} from "./AgentRegistry.sol";

/// The issuer verifies a Visa CLI HTTP signature before sponsoring the on-chain claim.
contract VisaAgentFaucet {
    AgentRegistry public immutable registry;
    address public immutable issuer;
    uint256 public immutable drip;
    mapping(bytes32 => bool) public claimed;

    event Claimed(bytes32 indexed agentHash, address indexed recipient, bytes32 indexed recordId, uint256 amount);

    constructor(AgentRegistry registry_, address issuer_, uint256 drip_) payable {
        require(address(registry_).code.length > 0 && issuer_ != address(0) && drip_ > 0, "invalid config");
        registry = registry_;
        issuer = issuer_;
        drip = drip_;
    }

    function claim(bytes32 id, bytes32 expectedKeyHash, bytes32 expectedAgentHash, address payable to, uint64 deadline)
        external
    {
        require(msg.sender == issuer && block.timestamp <= deadline && to != address(0), "invalid grant");
        Record memory r = registry.get(id);
        require(
            registry.isCurrent(id) && r.observation.profile == 1 && r.observation.directory == 1
                && r.observation.keyType == 1 && r.observation.publicKey.length == 32
                && keccak256(r.observation.publicKey) == expectedKeyHash && bytes(r.observation.agentId).length != 0,
            "ineligible key"
        );
        bytes32 agentHash = keccak256(bytes(r.observation.agentId));
        require(agentHash == expectedAgentHash && !claimed[agentHash], "invalid or used agent");
        claimed[agentHash] = true;
        (bool paid,) = to.call{value: drip}("");
        require(paid, "payment failed");
        emit Claimed(agentHash, to, id, drip);
    }

    receive() external payable {}
}
