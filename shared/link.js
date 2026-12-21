import { getAddress, MaxUint256, Signature, Wallet } from 'ethers'

const dropFields = [
  { name: 'linkId', type: 'address' },
  { name: 'tokenId', type: 'uint256' },
  { name: 'deadline', type: 'uint256' },
]

export const dropTypes = { Drop: dropFields }
export const receiveTypes = { Receive: [...dropFields, { name: 'recipient', type: 'address' }] }

export function domainFor({ chainId, campaign }) {
  return { name: 'LinkdropCampaign', version: '1', chainId, verifyingContract: campaign }
}

export function uint256(value) {
  if (!/^(0|[1-9][0-9]{0,77})$/.test(value) || BigInt(value) > MaxUint256) {
    throw new Error('Expected an unsigned 256-bit decimal integer.')
  }
  return BigInt(value).toString()
}

export function claimBaseUrl(value) {
  const url = new URL(value)
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) {
    throw new Error('Use an HTTPS claim URL, or HTTP on localhost for development.')
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error('Use a claim URL without credentials, a query, or a fragment.')
  }
  return url
}

export function encodeLink(base, { chainId, campaign, collection, tokenId, deadline, linkKey, signature }) {
  const url = claimBaseUrl(base)
  url.hash = new URLSearchParams({
    v: '1',
    chain: chainId,
    campaign,
    collection,
    token: tokenId,
    expires: deadline,
    key: linkKey,
    sig: signature,
  }).toString()
  return url.toString()
}

export function decodeLink(fragment) {
  const params = new URLSearchParams(fragment.replace(/^#/, ''))
  for (const field of ['v', 'chain', 'campaign', 'collection', 'token', 'expires', 'key', 'sig']) {
    if (params.getAll(field).length !== 1) throw new Error('The claim link is incomplete or invalid.')
  }
  if (params.get('v') !== '1') throw new Error('This claim link version is unsupported.')
  const campaign = getAddress(params.get('campaign'))
  const collection = getAddress(params.get('collection'))
  const chainId = uint256(params.get('chain'))
  const deadline = uint256(params.get('expires'))
  if (chainId === '0' || Number(deadline) > 8_640_000_000_000) throw new Error('Invalid chain or expiry.')
  const linkWallet = new Wallet(params.get('key'))
  const drop = { linkId: linkWallet.address, tokenId: uint256(params.get('token')), deadline }
  return {
    campaign,
    collection,
    chainId,
    drop,
    linkWallet,
    signature: Signature.from(params.get('sig')).serialized,
  }
}
