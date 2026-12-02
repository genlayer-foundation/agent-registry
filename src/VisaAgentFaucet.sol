// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {VisaSignedAction} from "./VisaSignedAction.sol";
import {AgentRegistry, Record} from "./AgentRegistry.sol";

abstract contract VisaFaucet is VisaSignedAction {
    uint256 public immutable drip;
    VisaFaucet public immutable previousPool;
    mapping(bytes32 => bool) private paidHere;

    event Claimed(bytes32 indexed agentHash, address indexed recipient, bytes32 indexed recordId, uint256 amount);

    constructor(AgentRegistry registry_, uint256 drip_, VisaFaucet previous_) payable VisaSignedAction(registry_) {
        require(drip_ > 0, "invalid config");
        drip = drip_;
        previousPool = previous_;
    }

    function claimed(bytes32 subject) public view returns (bool) {
        return paidHere[subject] || (address(previousPool) != address(0) && previousPool.claimed(subject));
    }

    function claimPath() public view returns (string memory) {
        return string.concat("/faucets/", decimal(block.chainid), "/", addressHex(address(this)), "/claims");
    }

    function pay(string calldata kid, address payable recipient, Proof calldata proof, uint8 profile) internal {
        require(recipient != address(0), "invalid request");
        (bytes32 id, Record memory r) = currentKey(profile, kid, proof);
        bytes32 agentHash = profile == 1 ? keccak256(bytes(r.observation.agentId)) : keccak256(r.observation.publicKey);
        require(!claimed(agentHash), "already claimed");

        bytes32 digest = sha256(abi.encodePacked('{"recipient":"', addressHex(recipient), '"}'));
        verifyProof(r.observation.publicKey, kid, proof, claimPath(), digest, profile == 3);
        paidHere[agentHash] = true;
        (bool paid,) = recipient.call{value: drip}("");
        require(paid, "payment failed");
        emit Claimed(agentHash, recipient, id, drip);
    }

    receive() external payable {}
}

/// One payout per production Visa CLI agent ID, including across key rotations.
contract VisaAgentFaucet is VisaFaucet {
    constructor(AgentRegistry registry_, uint256 drip_, VisaFaucet previous_)
        payable
        VisaFaucet(registry_, drip_, previous_)
    {}

    function claim(string calldata kid, address payable recipient, Proof calldata proof) external {
        pay(kid, recipient, proof, 1);
    }
}
