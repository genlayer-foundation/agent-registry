// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {VisaFaucet} from "./VisaAgentFaucet.sol";
import {AgentRegistry, Record} from "./AgentRegistry.sol";

/// Independently funded testnet payout, once per listed signing key.
contract VisaDirectoryFaucet is VisaFaucet {
    constructor(AgentRegistry registry_, uint256 drip_, VisaFaucet previous_, address payoutToken_)
        payable
        VisaFaucet(registry_, drip_, previous_, payoutToken_)
    {
        require(block.chainid == 84532 || block.chainid == 4221, "testnets only");
    }

    function claim(uint8 profile, string calldata kid, address payable recipient, Proof calldata proof) external {
        require(profile == 2 || profile == 3, "directory profile required");
        pay(kid, recipient, proof, profile);
    }

    function eligibleKey(Record memory r) internal pure override returns (bool) {
        if (r.observation.profile == 2) return super.eligibleKey(r);
        return r.observation.profile == 3 && r.observation.directory == 2
            && ((r.observation.keyType == 1 && r.observation.publicKey.length == 32)
                || (r.observation.keyType == 2 && r.observation.publicKey.length == 64));
    }
}
