// SPDX-License-Identifier: GPL-3.0-only
pragma solidity 0.8.39;

import {ERC721} from "@openzeppelin/contracts/token/ERC721/ERC721.sol";

contract TestNFT is ERC721 {
    constructor() ERC721("Demo Collection", "DEMO") {}

    function mint(address recipient, uint256 tokenId) external {
        _safeMint(recipient, tokenId);
    }
}
