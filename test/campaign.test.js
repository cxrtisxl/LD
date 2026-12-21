import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { Contract, ContractFactory, getAddress, JsonRpcProvider, parseEther, toQuantity } from 'ethers'
import { decodeLink, domainFor, dropTypes, receiveTypes } from '../shared/link.js'

const execute = promisify(execFile)
const cli = fileURLToPath(new URL('../cli/campaign.js', import.meta.url))
const loadArtifact = async (name) => JSON.parse(
  await readFile(new URL(`../artifacts/${name}.json`, import.meta.url), 'utf8'),
)

let anvil, provider, temporary, rpc, directory, distributor, recipient, other, nft, campaign, manifest

async function startAnvil() {
  const socket = createServer()
  socket.listen(0, '127.0.0.1')
  await once(socket, 'listening')
  const { port } = socket.address()
  socket.close()
  await once(socket, 'close')
  rpc = `http://127.0.0.1:${port}`
  anvil = spawn('anvil', ['--host', '127.0.0.1', '--port', String(port), '--chain-id', '31337', '--silent'])
  let startError
  anvil.on('error', (error) => { startError = error })
  for (let attempt = 0; attempt < 100; attempt++) {
    if (startError) throw startError
    if (anvil.exitCode !== null) throw new Error(`Anvil exited with status ${anvil.exitCode}.`)
    try {
      const response = await fetch(rpc, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }),
        signal: AbortSignal.timeout(500),
      })
      if ((await response.json()).result === '0x7a69') return
    } catch {
      // The subprocess may not have opened the port yet.
    }
    await delay(50)
  }
  throw new Error('Anvil did not start.')
}

function rejectWith(name) {
  return (error) => error.revert?.name === name
}

function linkFor(index) {
  return decodeLink(new URL(manifest.links[index].url).hash)
}

async function claimArguments(link, address) {
  const { drop, linkWallet, signature } = link
  const receiverSignature = await linkWallet.signTypedData(
    domainFor(link), receiveTypes, { ...drop, recipient: address },
  )
  return [drop.linkId, drop.tokenId, drop.deadline, address, signature, receiverSignature]
}

before(async () => {
  await startAnvil()
  provider = new JsonRpcProvider(rpc, undefined, { cacheTimeout: -1, pollingInterval: 200 })
  distributor = await provider.getSigner(0)
  recipient = await provider.getSigner(1)
  other = await provider.getSigner(2)
  temporary = await mkdtemp(join(tmpdir(), 'ld-test-'))
  directory = join(temporary, 'campaign')

  const fixture = await loadArtifact('TestNFT')
  nft = await new ContractFactory(fixture.abi, fixture.bytecode, distributor).deploy()
  await nft.waitForDeployment()
  for (const tokenId of [41, 42, 43]) {
    await (await nft.mint(distributor.address, tokenId)).wait()
  }

  const { stdout } = await execute(process.execPath, [
    cli, 'create', '--dev', '--rpc', rpc, '--collection', await nft.getAddress(),
    '--tokens', '41-42,43', '--claim-url', 'http://localhost:5173/', '--out', directory,
  ])
  const manifestPath = join(directory, 'campaign.json')
  manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
  assert.equal(manifest.links.length, 3)
  assert.equal((await stat(manifestPath)).mode & 0o077, 0)
  assert.ok(manifest.links.every(({ url }) => !stdout.includes(url)))
  const { abi } = await loadArtifact('LinkdropCampaign')
  campaign = new Contract(manifest.campaign, abi, recipient)
}, { timeout: 25000 })

after(async () => {
  provider?.destroy()
  if (anvil?.pid && anvil.exitCode === null) {
    anvil.kill()
    await once(anvil, 'exit')
  }
  if (temporary) await rm(temporary, { recursive: true })
})

test('CLI deploys a campaign and issues one link per NFT from a range and an individual ID', async () => {
  assert.equal(await campaign.distributor(), distributor.address)
  assert.equal(await campaign.collection(), await nft.getAddress())
  assert.ok(await nft.isApprovedForAll(distributor.address, manifest.campaign))
  assert.deepEqual(manifest.links.map(({ tokenId }) => tokenId), ['41', '42', '43'])
  assert.equal(new Set(manifest.links.map(({ linkId }) => linkId)).size, 3)
})

test('CLI rejects descending ranges and overlaps before deploying', async () => {
  const invalidOutput = join(temporary, 'invalid')
  const args = [
    cli, 'create', '--dev', '--rpc', rpc, '--collection', await nft.getAddress(),
    '--claim-url', 'http://localhost:5173/', '--out', invalidOutput,
  ]
  for (const [tokens, error] of [
    ['43-41', /Token range must be ascending/],
    ['42,41-43', /Token IDs must be unique/],
  ]) {
    await assert.rejects(execute(process.execPath, [...args, '--tokens', tokens]), { message: error })
  }
  await assert.rejects(stat(invalidOutput), { code: 'ENOENT' })
})

test('Cast keystore signs a multi-token campaign with one approval transaction', async () => {
  const keyDirectory = join(temporary, 'keystores')
  await mkdir(keyDirectory, { mode: 0o700 })
  const passwordFile = join(temporary, 'test-password')
  const password = 'Temporary local test password'
  await writeFile(passwordFile, password, { mode: 0o600 })
  await execute('cast', ['wallet', 'new', keyDirectory, 'distributor'], {
    env: { ...process.env, CAST_PASSWORD: password },
  })
  const keystoreArgs = ['--keystore', join(keyDirectory, 'distributor'), '--password-file', passwordFile]
  const { stdout } = await execute('cast', ['wallet', 'address', ...keystoreArgs])
  const castDistributor = getAddress(stdout.trim())
  await provider.send('anvil_setBalance', [castDistributor, toQuantity(parseEther('1'))])
  for (const tokenId of [51, 52, 53]) {
    await (await nft.mint(castDistributor, tokenId)).wait()
  }

  const out = join(temporary, 'cast-campaign')
  const castArgs = [...keystoreArgs, '--rpc', rpc, '--out', out]
  await execute(process.execPath, [
    cli, 'create', ...castArgs, '--collection', await nft.getAddress(),
    '--tokens', '51-53', '--claim-url', 'http://localhost:5173/',
  ])
  const castManifest = JSON.parse(await readFile(join(out, 'campaign.json'), 'utf8'))
  const deployment = JSON.parse(await readFile(join(out, 'deployment.json'), 'utf8'))
  assert.deepEqual(deployment, {
    chainId: '31337', distributor: castDistributor, collection: await nft.getAddress(), campaign: castManifest.campaign,
  })
  assert.deepEqual(castManifest.links.map(({ tokenId }) => tokenId), ['51', '52', '53'])
  assert.equal(await provider.getTransactionCount(castDistributor), 2)
  const approvals = await nft.queryFilter(nft.filters.ApprovalForAll(castDistributor, deployment.campaign))
  assert.equal(approvals.length, 1)
  assert.equal(approvals[0].args.approved, true)

  await execute(process.execPath, [cli, 'approve', ...castArgs])
  assert.equal(await provider.getTransactionCount(castDistributor), 2)
  const link = decodeLink(new URL(castManifest.links[0].url).hash)
  const { abi } = await loadArtifact('LinkdropCampaign')
  const castCampaign = new Contract(deployment.campaign, abi, recipient)
  await (await castCampaign.claim(...await claimArguments(link, recipient.address))).wait()
  assert.equal(await nft.ownerOf(51), recipient.address)
}, { timeout: 30000 })

test('the recipient can claim the exact NFT and the link is consumed once', async () => {
  const link = linkFor(0)
  const args = await claimArguments(link, recipient.address)
  await (await campaign.claim(...args)).wait()
  assert.equal(await nft.ownerOf(41), recipient.address)
  assert.equal(await nft.ownerOf(42), distributor.address)
  assert.ok(await campaign.claimed(link.drop.linkId))
  await assert.rejects(campaign.claim.staticCall(...args), rejectWith('AlreadyClaimed'))
})

test('a valid claim remains bound to its destination even when another wallet submits it', async () => {
  const link = linkFor(1)
  const args = await claimArguments(link, recipient.address)
  const wrongRecipient = [...args]
  wrongRecipient[3] = other.address
  await assert.rejects(campaign.claim.staticCall(...wrongRecipient), rejectWith('InvalidRecipientSignature'))
  await (await campaign.connect(other).claim(...args)).wait()
  assert.equal(await nft.ownerOf(42), recipient.address)
})

test('the campaign signature binds the exact token and contract domain', async () => {
  const link = linkFor(2)
  const wrongToken = { ...link, drop: { ...link.drop, tokenId: '44' } }
  await assert.rejects(
    campaign.claim.staticCall(...await claimArguments(wrongToken, recipient.address)),
    rejectWith('InvalidCampaignSignature'),
  )
  const wrongDomain = { ...domainFor(link), verifyingContract: other.address }
  const signature = await distributor.signTypedData(wrongDomain, dropTypes, link.drop)
  await assert.rejects(
    campaign.claim.staticCall(...await claimArguments({ ...link, signature }, recipient.address)),
    rejectWith('InvalidCampaignSignature'),
  )
  const wrongChain = { ...domainFor(link), chainId: 1 }
  const wrongChainSignature = await distributor.signTypedData(wrongChain, dropTypes, link.drop)
  await assert.rejects(
    campaign.claim.staticCall(...await claimArguments({ ...link, signature: wrongChainSignature }, recipient.address)),
    rejectWith('InvalidCampaignSignature'),
  )
  assert.equal(await nft.ownerOf(43), distributor.address)
  assert.equal(await campaign.claimed(link.drop.linkId), false)
})

test('a failed transfer preserves the link and the saved campaign can be reapproved', async () => {
  const link = linkFor(2)
  await (await nft.setApprovalForAll(manifest.campaign, false)).wait()
  const args = await claimArguments(link, recipient.address)
  const tx = await campaign.claim(...args, { gasLimit: 300000 })
  await assert.rejects(tx.wait(), { code: 'CALL_EXCEPTION' })
  assert.equal(await campaign.claimed(link.drop.linkId), false)
  assert.equal(await nft.ownerOf(43), distributor.address)

  await execute(process.execPath, [cli, 'approve', '--dev', '--rpc', rpc, '--out', directory])
  assert.ok(await nft.isApprovedForAll(distributor.address, manifest.campaign))
  await campaign.claim.staticCall(...args)
})

test('an unused link stops accepting claims after its expiry', async () => {
  const link = linkFor(2)
  const args = await claimArguments(link, recipient.address)
  await provider.send('evm_increaseTime', [7 * 24 * 3600 + 1])
  await provider.send('evm_mine', [])
  await assert.rejects(campaign.claim.staticCall(...args), rejectWith('Expired'))
  assert.equal(await nft.ownerOf(43), distributor.address)
})
