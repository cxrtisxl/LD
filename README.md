# Linkdrop ERC-721 campaigns

Generate individual NFT claim links for a collection you own. The recipient connects a wallet and pays gas to claim the NFT. The claim page is static and reads the signed payload from the link fragment.

The campaign contract adapts the two-signature ERC-721 flow in [LinkdropHQ/linkdrop-contracts](https://github.com/LinkdropHQ/linkdrop-contracts/blob/main/contracts/linkdrop/LinkdropERC721.sol). Each deployment represents one collection and one distributor. NFTs stay with the distributor until a claim succeeds.

## Run

Use Node 22.12 or newer. Anvil is required for the integration tests and optional for regular use. The compiler targets the Cancun EVM.

```sh
npm ci
npm run build
npm test
```

Serve `dist/` over HTTPS, or use `npm run dev` for local development. The claim page uses an injected Ethereum wallet and shows the collection, token ID, campaign, and chain before the recipient submits a transaction.

## Create a campaign

Use an EVM RPC URL for your chosen chain and the collection address on that chain. Supply the distributor's private key to the CLI via `LINKDROP_OWNER_KEY` in your shell environment. The distributor must own every token in the list and have enough native currency for the deployment and approval transactions.

```sh
mkdir -p campaigns
npm run campaign -- create \
  --rpc "$RPC_URL" \
  --collection "$NFT_COLLECTION" \
  --tokens 41-43 \
  --claim-url https://claims.example.com/ \
  --out campaigns/drop-1
```

`--tokens 41-43` includes IDs 41, 42, and 43. You can mix individual IDs and ranges, such as `--tokens 41-43,48,51-53`. Ranges must be ascending, and the CLI rejects any ID that appears more than once.

Links expire after 168 hours by default. Set `--hours` to choose a different lifetime. For Anvil, use `--dev` instead of supplying a private key. This selects Anvil's unlocked account 0 on a loopback RPC with chain ID 31337. In that case, use `http://localhost:5173/` as the claim URL and connect your browser wallet to the same Anvil chain.

The CLI checks token ownership, deploys the campaign, saves the links, and calls `setApprovalForAll` on the collection for the new campaign address. Distribute the individual URLs from `campaigns/drop-1/campaign.json`. Keep that file private because it contains all the bearer links.

If approval fails after deployment, retry using the same distributor and output directory. The command checks the original deployment transaction against the compiled bytecode before granting approval.

```sh
npm run campaign -- approve --rpc "$RPC_URL" --out campaigns/drop-1
```

## Security model

- The distributor signs the link address, token ID, and expiry. The link key signs those fields and the destination address. Both signatures use EIP-712 with the active chain ID and campaign address.
- The contract checks both signatures and consumes the link before calling `safeTransferFrom`. A reverted transfer rolls back the consumed flag. The collection and distributor are immutable.
- Anyone who obtains an unclaimed URL can authorize their own destination. Share links privately and host the claim page on an origin you control. The URL fragment contains the temporary link key. The claim page signs locally and sends the resulting signature to the wallet for transaction submission.
- The campaign is an operator for the entire collection held by the distributor. It can transfer only tokens authorized by valid campaign signatures. To stop all outstanding claims, revoke the campaign's operator approval on the NFT contract. Keep approval revoked while those links are still valid.
- The local tests verify token ownership changes, signature scope, expiry, one-time redemption, and transfer rollback. This repository has not undergone an independent audit.
