import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { Contract, ContractFactory, getAddress, JsonRpcProvider, Wallet } from 'ethers'
import { claimBaseUrl, domainFor, dropTypes, encodeLink, uint256 } from '../shared/link.js'

const ERC721 = [
  'function ownerOf(uint256 tokenId) view returns (address)',
  'function isApprovedForAll(address owner, address operator) view returns (bool)',
  'function setApprovalForAll(address operator, bool approved)',
]

const usage = `Usage:
  npm run campaign -- create --collection ADDRESS --tokens 1-3 --claim-url HTTPS_URL --out DIRECTORY
  npm run campaign -- approve --out DIRECTORY

Options:
  --tokens LIST   Comma-separated IDs and inclusive ranges, e.g. 1-3,8,10-12
  --rpc URL       EVM RPC URL (default http://127.0.0.1:8545)
  --hours N       Hours until expiry, from chain time (default 168)
  --dev           Use unlocked account 0 on a loopback RPC with chain ID 31337

Use LINKDROP_OWNER_KEY for a key supplied by your environment. Run npm run compile first.`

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

async function getDistributor(provider, rpc, dev, chainId) {
  if (dev) {
    if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(rpc).hostname) || chainId !== '31337') {
      throw new Error('--dev requires a loopback RPC and chain ID 31337.')
    }
    return provider.getSigner(0)
  }
  try {
    return new Wallet(process.env.LINKDROP_OWNER_KEY, provider)
  } catch {
    throw new Error('Set LINKDROP_OWNER_KEY to a valid distributor private key, or use --dev for Anvil.')
  }
}

async function ensureApproval(nft, distributor, campaign) {
  if (await nft.isApprovedForAll(distributor, campaign)) return
  const approval = await nft.setApprovalForAll(campaign, true)
  console.log(`Approval transaction: ${approval.hash}`)
  await approval.wait()
  if (!await nft.isApprovedForAll(distributor, campaign)) {
    throw new Error('The collection did not grant the campaign operator approval.')
  }
}

async function createCampaign({ values, provider, factory, distributor, chainId, directory }) {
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

  const nft = new Contract(collection, ERC721, factory.runner)
  for (const tokenId of expandTokenRanges(tokenRanges)) {
    const owner = await nft.ownerOf(tokenId)
    if (owner !== distributor) throw new Error(`The distributor does not own token #${tokenId}.`)
  }

  await mkdir(directory, { mode: 0o700 })
  const deployed = await factory.deploy(collection)
  const deployment = deployed.deploymentTransaction()
  console.log(`Deployment transaction: ${deployment.hash}`)
  await deployed.waitForDeployment()
  const campaign = await deployed.getAddress()
  const domain = domainFor({ chainId, campaign })

  const links = []
  for (const tokenId of expandTokenRanges(tokenRanges)) {
    const linkWallet = Wallet.createRandom()
    const drop = { linkId: linkWallet.address, tokenId, deadline }
    const signature = await factory.runner.signTypedData(domain, dropTypes, drop)
    const url = encodeLink(baseUrl, {
      chainId, campaign, collection, tokenId, deadline, linkKey: linkWallet.privateKey, signature,
    })
    links.push({ tokenId, linkId: drop.linkId, url })
  }

  const manifest = { chainId, distributor, campaign, collection, deadline, deployment: deployment.hash, links }
  const path = join(directory, 'campaign.json')
  await writeFile(path, JSON.stringify(manifest, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
  console.log(`Saved ${links.length} private claim link(s) to ${path}.`)

  try {
    await ensureApproval(nft, distributor, campaign)
  } catch (error) {
    console.error('Campaign deployed and links saved. Use the approve command with the same --out to retry approval.')
    throw error
  }
}

async function approveCampaign({ provider, factory, distributor, chainId, directory }) {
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
  const nft = new Contract(collection, ERC721, factory.runner)
  await ensureApproval(nft, distributor, campaign)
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

  const artifact = JSON.parse(await readFile(new URL('../artifacts/LinkdropCampaign.json', import.meta.url), 'utf8'))
  const provider = new JsonRpcProvider(values.rpc, undefined, { cacheTimeout: -1, pollingInterval: 500 })
  try {
    const chainId = (await provider.getNetwork()).chainId.toString()
    const signer = await getDistributor(provider, values.rpc, values.dev, chainId)
    const distributor = await signer.getAddress()
    const factory = new ContractFactory(artifact.abi, artifact.bytecode, signer)
    const options = { values, provider, factory, distributor, chainId, directory: resolve(values.out) }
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
