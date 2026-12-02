// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

/// Offline demo subset of the ERC-8004 / ERC-721 interface.
contract IdentityFixture {
    uint256 private next;
    mapping(uint256 => address) private owners;
    mapping(address => uint256) public balanceOf;

    event Transfer(address indexed from, address indexed to, uint256 indexed tokenId);

    function register() external returns (uint256 id) {
        return mint();
    }

    function register(string calldata) external returns (uint256) {
        return mint();
    }

    function mint() private returns (uint256 id) {
        id = next++;
        ++balanceOf[msg.sender];
        owners[id] = msg.sender;
        emit Transfer(address(0), msg.sender, id);
    }

    function ownerOf(uint256 id) public view returns (address) {
        require(owners[id] != address(0), "unregistered");
        return owners[id];
    }

    function transferFrom(address from, address to, uint256 id) external {
        require(msg.sender == from && ownerOf(id) == from && to != address(0));
        --balanceOf[from];
        ++balanceOf[to];
        owners[id] = to;
        emit Transfer(from, to, id);
    }
}
