import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { Contract, ContractFactory, getAddress, JsonRpcProvider, Wallet } from 'ethers'
import { claimBaseUrl, domainFor, encodeLink, uint256 } from '../shared/link.js'
import { getDistributor } from './distributor.js'

const ERC721 = [
  'function ownerOf(uint256 tokenId) view returns (address)',
  'function isApprovedForAll(address owner, address operator) view returns (bool)',
  'function setApprovalForAll(address operator, bool approved)',
]

const usage = `Usage:
  npm run campaign -- create --account NAME --collection ADDRESS --tokens 1-3 --claim-url HTTPS_URL --out DIRECTORY
  npm run campaign -- approve --account NAME --out DIRECTORY

Options:
  --tokens LIST   Comma-separated IDs and inclusive ranges, e.g. 1-3,8,10-12
  --rpc URL       EVM RPC URL (default http://127.0.0.1:8545)
  --hours N       Hours until expiry, from chain time (default 168)
  --account NAME  Cast keystore account
  --keystore PATH Encrypted Cast keystore file, as an alternative to --account
  --password-file PATH  Keystore password file for unattended signing
  --dev           Use unlocked account 0 on a loopback RPC with chain ID 31337

Run npm run compile first.`

function parseTokenRanges(specification) {
  const ranges = specification.split(',').map((entry) => {
    const bounds = entry.split('-')
    if (bounds.length > 2) throw new Error(`Invalid token range: ${entry}.`)
    const [start, end = start] = bounds.map((bound) => BigInt(uint256(bound.trim())))
    if (end < start) throw new Error(`Token range must be ascending: ${entry}.`)
    return { start, end }
  })

  let previousEnd = -1n
  for (const { start, end } of ranges.toSorted((a, b) => Number(a.start - b.start))) {
    if (start <= previousEnd) throw new Error('Token IDs must be unique. Check for overlapping ranges.')
    previousEnd = end
  }
  return ranges
}

function* expandTokenRanges(ranges) {
  for (const { start, end } of ranges) {
    for (let id = start; id <= end; id++) yield id.toString()
  }
}

async function ensureApproval({ provider, signer }, nft, campaign) {
  if (await nft.isApprovedForAll(signer.address, campaign)) return
  const data = nft.interface.encodeFunctionData('setApprovalForAll', [campaign, true])
  const approval = await signer.send({ to: await nft.getAddress(), data })
  console.log(`Approval transaction: ${approval}`)
  const receipt = await provider.waitForTransaction(approval)
  if (receipt?.status !== 1 || !await nft.isApprovedForAll(signer.address, campaign)) {
    throw new Error('The collection did not grant the campaign operator approval.')
  }
}

async function createCampaign({ values, provider, factory, signer, chainId, directory }) {
  if (!values.collection || !values.tokens || !values['claim-url']) {
    throw new Error('Create requires --collection, --tokens, and --claim-url.')
  }
  const collection = getAddress(values.collection)
  const baseUrl = claimBaseUrl(values['claim-url']).href
  const tokenRanges = parseTokenRanges(values.tokens)
  const hours = BigInt(uint256(values.hours))
  if (hours < 1n) throw new Error('--hours must be positive.')
  const block = await provider.getBlock('latest')
  const expiry = BigInt(block.timestamp) + hours * 3600n
  if (expiry > 8_640_000_000_000n) throw new Error('Expiry exceeds the supported date range.')
  const deadline = expiry.toString()

  const distributor = signer.address
  const nft = new Contract(collection, ERC721, provider)
  for (const tokenId of expandTokenRanges(tokenRanges)) {
    const owner = await nft.ownerOf(tokenId)
    if (owner !== distributor) throw new Error(`The distributor does not own token #${tokenId}.`)
  }

  await mkdir(directory, { mode: 0o700 })
  const deployment = await signer.send(await factory.getDeployTransaction(collection))
  console.log(`Deployment transaction: ${deployment}`)
  const receipt = await provider.waitForTransaction(deployment)
  if (receipt?.status !== 1 || !receipt.contractAddress || receipt.from !== distributor) {
    throw new Error('The campaign deployment could not be confirmed.')
  }
  const campaign = receipt.contractAddress
  const domain = domainFor({ chainId, campaign })

  const links = []
  for (const tokenId of expandTokenRanges(tokenRanges)) {
    const linkWallet = Wallet.createRandom()
    const drop = { linkId: linkWallet.address, tokenId, deadline }
    const signature = await signer.signDrop(domain, drop)
    const url = encodeLink(baseUrl, {
      chainId, campaign, collection, tokenId, deadline, linkKey: linkWallet.privateKey, signature,
    })
    links.push({ tokenId, linkId: drop.linkId, url })
  }

  const publicDeployment = { chainId, distributor, campaign, collection }
  const manifest = { ...publicDeployment, deadline, deployment, links }
  const path = join(directory, 'campaign.json')
  await writeFile(path, JSON.stringify(manifest, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
  console.log(`Saved ${links.length} private claim link(s) to ${path}.`)
  const publicPath = join(directory, 'deployment.json')
  await writeFile(publicPath, JSON.stringify(publicDeployment, null, 2) + '\n', { flag: 'wx' })
  console.log(`Saved public allowlist entry to ${publicPath}.`)

  try {
    await ensureApproval({ provider, signer }, nft, campaign)
  } catch (error) {
    console.error('Campaign deployed and links saved. Use the approve command with the same --out to retry approval.')
    throw error
  }
}

async function approveCampaign({ provider, factory, signer, chainId, directory }) {
  const distributor = signer.address
  const manifest = JSON.parse(await readFile(join(directory, 'campaign.json'), 'utf8'))
  if (manifest.chainId !== chainId || manifest.distributor !== distributor) {
    throw new Error('The selected chain and distributor must match the campaign manifest.')
  }
  const campaign = getAddress(manifest.campaign)
  const collection = getAddress(manifest.collection)
  const expected = await factory.getDeployTransaction(collection)
  const receipt = await provider.getTransactionReceipt(manifest.deployment)
  const transaction = await provider.getTransaction(manifest.deployment)
  if (receipt?.status !== 1 || receipt.contractAddress !== campaign || transaction?.from !== distributor
      || transaction.to !== null || transaction.data !== expected.data) {
    throw new Error('The manifest does not match a confirmed deployment of this campaign contract.')
  }
  const nft = new Contract(collection, ERC721, provider)
  await ensureApproval({ provider, signer }, nft, campaign)
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      rpc: { type: 'string', default: 'http://127.0.0.1:8545' },
      collection: { type: 'string' },
      tokens: { type: 'string' },
      'claim-url': { type: 'string' },
      out: { type: 'string' },
      hours: { type: 'string', default: '168' },
      account: { type: 'string' },
      keystore: { type: 'string' },
      'password-file': { type: 'string' },
      dev: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  })
  if (values.help || positionals.length === 0) {
    console.log(usage)
    return
  }
  const [command] = positionals
  if (positionals.length !== 1 || !['create', 'approve'].includes(command) || !values.out) {
    throw new Error('Specify create or approve and an --out directory. See --help.')
  }
  if ([values.dev, values.account, values.keystore].filter(Boolean).length !== 1) {
    throw new Error('Choose one of --account, --keystore, or --dev.')
  }
  if (values.dev && values['password-file']) throw new Error('--password-file requires a Cast keystore.')

  const artifact = JSON.parse(await readFile(new URL('../artifacts/LinkdropCampaign.json', import.meta.url), 'utf8'))
  const provider = new JsonRpcProvider(values.rpc, undefined, { cacheTimeout: -1, pollingInterval: 500 })
  try {
    const chainId = (await provider.getNetwork()).chainId.toString()
    const signer = await getDistributor(provider, values, chainId)
    const factory = new ContractFactory(artifact.abi, artifact.bytecode)
    const options = { values, provider, factory, signer, chainId, directory: resolve(values.out) }
    if (command === 'create') await createCampaign(options)
    else await approveCampaign(options)
    console.log('Campaign approved for claims.')
  } finally {
    provider.destroy()
  }
}

main().catch((error) => {
  console.error(error.shortMessage || error.message)
  process.exitCode = 1
})
