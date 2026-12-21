# Linkdrop ERC-721 campaigns

Generate individual NFT claim links for a collection you own. The recipient connects a wallet and pays gas to claim the NFT. The claim page is static and reads the signed payload from the link fragment.

The campaign contract adapts the two-signature ERC-721 flow in [LinkdropHQ/linkdrop-contracts](https://github.com/LinkdropHQ/linkdrop-contracts/blob/main/contracts/linkdrop/LinkdropERC721.sol). Each deployment represents one collection and one distributor. NFTs stay with the distributor until a claim succeeds.

## Run

Use Node 22.12 or newer and Foundry's Cast for production campaign creation. The integration tests use Cast and Anvil. The compiler targets the Cancun EVM.

```sh
npm ci
npm run build
npm test
```

Serve `dist/` over HTTPS, or use `npm run dev` for local development. The claim page uses an injected Ethereum wallet and shows the collection, token ID, campaign, and chain before the recipient submits a transaction.

## Create a campaign

Use an EVM RPC URL for your chosen chain and the collection address on that chain. The distributor must own every listed token and have enough native currency for deployment and approval. Import the distributor key using Cast's hidden prompts, then select the encrypted account by name.

```sh
cast wallet import distributor --interactive
mkdir -p campaigns
npm run campaign -- create \
  --account distributor \
  --rpc "$RPC_URL" \
  --collection "$NFT_COLLECTION" \
  --tokens 41-43 \
  --claim-url https://claims.example.com/ \
  --out campaigns/drop-1
```

`--tokens 41-43` includes IDs 41, 42, and 43. You can mix individual IDs and ranges, such as `--tokens 41-43,48,51-53`. Ranges must be ascending, and the CLI rejects any ID that appears more than once.

Cast reads the private key from its encrypted keystore and signs the deployment, approval, and each claim authorization. Use `--keystore /path/to/keyfile` to select a Cast keyfile by path. For unattended signing, pass `--password-file /path/to/password-file` and keep the file private outside the repository. Without that flag, Cast prompts for the keystore password.

Links expire after 168 hours by default. Set `--hours` to choose a different lifetime. For Anvil, use `--dev` in place of `--account`. This selects unlocked account 0 on a loopback RPC with chain ID 31337. In that case, use `http://localhost:5173/` as the claim URL and connect your browser wallet to the same Anvil chain.

The CLI checks token ownership, deploys the campaign, saves the links, and sends one `setApprovalForAll` transaction for the campaign. The output directory contains two files.

- `campaign.json` holds the private claim URLs. Share individual URLs with recipients.
- `deployment.json` holds the public chain ID, campaign contract, collection, and distributor for the claim page.

If approval fails after deployment, retry using the same distributor and output directory. The command checks the original deployment transaction against the compiled bytecode before granting approval.

```sh
npm run campaign -- approve --account distributor --rpc "$RPC_URL" --out campaigns/drop-1
```

## Publish the claim page

1. Add the object from `campaigns/drop-1/deployment.json` to the array in `web/campaigns.json`. The checked-in allowlist starts empty. Add one entry per trusted deployment.
2. Run `npm run build` and serve `dist/` over HTTPS at the URL passed to `--claim-url`. Rebuild and redeploy the page when the allowlist changes.

The page checks the URL and its campaign signature against the allowlist before connecting a wallet. It then checks the campaign's collection and distributor on-chain and verifies the expected ERC-721 transfer in the transaction receipt.

## Security model

- The distributor signs the link address, token ID, and expiry. The link key signs those fields and the destination address. Both signatures use EIP-712 with the active chain ID and campaign address.
- The contract checks both signatures and consumes the link before calling `safeTransferFrom`. A reverted transfer rolls back the consumed flag. The collection and distributor are immutable.
- Anyone who obtains an unclaimed URL can authorize their own destination. Share links privately and host the claim page on an origin you control. The URL fragment contains the temporary link key. The claim page signs locally and sends the resulting signature to the wallet for transaction submission.
- The campaign is an operator for the entire collection held by the distributor. It can transfer only tokens authorized by valid campaign signatures. To stop all outstanding claims, revoke the campaign's operator approval on the NFT contract. Keep approval revoked while those links are still valid.
- The local tests verify token ownership changes, signature scope, expiry, one-time redemption, and transfer rollback. This repository has not undergone an independent audit.
