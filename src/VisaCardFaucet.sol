// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {AgentRegistry, Record} from "./AgentRegistry.sol";
import {VisaAgentFaucet, VisaFaucet} from "./VisaAgentFaucet.sol";
import {VisaIssuerClaims} from "./VisaIssuerClaims.sol";

contract VisaCardFaucet is VisaAgentFaucet {
    VisaIssuerClaims public immutable issuerClaims;
    address[] private issuers;
    mapping(address => uint256) private position;

    event CardIssuerChanged(address indexed issuer, bool trusted);

    constructor(AgentRegistry registry_, uint256 amount, VisaFaucet previous, address token, VisaIssuerClaims claims_)
        payable
        VisaAgentFaucet(registry_, amount, previous, token)
    {
        require(address(claims_.registry()) == address(registry_), "wrong issuer registry");
        issuerClaims = claims_;
    }

    function trustedIssuers() external view returns (address[] memory) {
        return issuers;
    }

    function trustsIssuer(address issuer) public view returns (bool) {
        return position[issuer] != 0;
    }

    function setTrustedIssuer(address issuer, bool trusted) external {
        require(msg.sender == registry.admin() && issuer != address(0), "invalid issuer policy");
        uint256 pos = position[issuer];
        if (trusted == (pos != 0)) return;
        if (trusted) {
            issuers.push(issuer);
            position[issuer] = issuers.length;
        } else {
            address last = issuers[issuers.length - 1];
            issuers[pos - 1] = last;
            position[last] = pos;
            issuers.pop();
            delete position[issuer];
        }
        emit CardIssuerChanged(issuer, trusted);
    }

    function claimWithIssuer(address issuer, string calldata kid, address payable recipient, Proof calldata proof)
        external
    {
        require(trustsIssuer(issuer), "untrusted issuer");
        bytes32 id = registry.keyId(2, kid);
        (VisaIssuerClaims.Attestation memory a, bool current) =
            issuerClaims.resolve(issuer, id, issuerClaims.CARD_VERIFIED());
        require(current, "no current card check");
        // Scope opaque subject identifiers to the issuer that supplied them.
        bytes32 subject = keccak256(abi.encode(issuer, a.subject));
        require(!claimed(subject), "already claimed");
        paidHere[subject] = true;
        pay(kid, recipient, proof, 2);
    }

    function markKeyPaid(Record memory r) internal override {
        bytes32 key = keccak256(r.observation.publicKey);
        require(!claimed(key), "already claimed");
        paidHere[key] = true;
    }
}
