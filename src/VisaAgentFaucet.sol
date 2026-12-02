// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {VisaSignedAction} from "./VisaSignedAction.sol";
import {AgentRegistry, Record} from "./AgentRegistry.sol";

/// One testnet payout per production Visa CLI agent. Anyone can submit its signed proof.
contract VisaAgentFaucet is VisaSignedAction {
    uint256 public immutable drip;
    mapping(bytes32 => bool) public claimed;

    event Claimed(bytes32 indexed agentHash, address indexed recipient, bytes32 indexed recordId, uint256 amount);

    constructor(AgentRegistry registry_, uint256 drip_) payable VisaSignedAction(registry_) {
        require(drip_ > 0, "invalid config");
        drip = drip_;
    }

    function claimPath() public view returns (string memory) {
        return string.concat("/faucets/", decimal(block.chainid), "/", addressHex(address(this)), "/claims");
    }

    function claim(string calldata kid, address payable recipient, Proof calldata proof) external {
        require(recipient != address(0), "invalid request");
        (bytes32 id, Record memory r) = currentKey(1, kid, proof);
        bytes32 agentHash = keccak256(bytes(r.observation.agentId));
        require(!claimed[agentHash], "already claimed");

        bytes32 digest = sha256(abi.encodePacked('{"recipient":"', addressHex(recipient), '"}'));
        verifyProof(r.observation.publicKey, kid, proof, claimPath(), digest);
        claimed[agentHash] = true;
        (bool paid,) = recipient.call{value: drip}("");
        require(paid, "payment failed");
        emit Claimed(agentHash, recipient, id, drip);
    }

    receive() external payable {}
}
