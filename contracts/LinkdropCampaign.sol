// SPDX-License-Identifier: GPL-3.0-only
pragma solidity 0.8.39;

// Adapted from LinkdropHQ/linkdrop-contracts, contracts/linkdrop/LinkdropERC721.sol (GPL-3.0).
import {IERC721} from "@openzeppelin/contracts/token/ERC721/IERC721.sol";
import {ERC165Checker} from "@openzeppelin/contracts/utils/introspection/ERC165Checker.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

contract LinkdropCampaign is EIP712, ReentrancyGuard {
    bytes32 private constant DROP_TYPEHASH =
        keccak256("Drop(address linkId,uint256 tokenId,uint256 deadline)");
    bytes32 private constant RECEIVE_TYPEHASH =
        keccak256("Receive(address linkId,uint256 tokenId,uint256 deadline,address recipient)");

    IERC721 public immutable collection;
    address public immutable distributor;
    mapping(address linkId => bool) public claimed;

    error InvalidCollection();
    error InvalidAddress();
    error Expired();
    error AlreadyClaimed();
    error InvalidCampaignSignature();
    error InvalidRecipientSignature();

    event Claimed(address indexed linkId, uint256 indexed tokenId, address indexed recipient);

    constructor(address collection_) EIP712("LinkdropCampaign", "1") {
        if (!ERC165Checker.supportsInterface(collection_, type(IERC721).interfaceId)) {
            revert InvalidCollection();
        }
        collection = IERC721(collection_);
        distributor = msg.sender;
    }

    function claim(
        address linkId,
        uint256 tokenId,
        uint256 deadline,
        address recipient,
        bytes calldata campaignSignature,
        bytes calldata recipientSignature
    ) external nonReentrant {
        if (linkId == address(0) || recipient == address(0)) revert InvalidAddress();
        if (block.timestamp > deadline) revert Expired();
        if (claimed[linkId]) revert AlreadyClaimed();

        bytes32 dropHash = _hashTypedDataV4(keccak256(abi.encode(DROP_TYPEHASH, linkId, tokenId, deadline)));
        if (ECDSA.recover(dropHash, campaignSignature) != distributor) revert InvalidCampaignSignature();

        bytes32 receiveHash =
            _hashTypedDataV4(keccak256(abi.encode(RECEIVE_TYPEHASH, linkId, tokenId, deadline, recipient)));
        if (ECDSA.recover(receiveHash, recipientSignature) != linkId) revert InvalidRecipientSignature();

        claimed[linkId] = true;
        collection.safeTransferFrom(distributor, recipient, tokenId);
        emit Claimed(linkId, tokenId, recipient);
    }
}
