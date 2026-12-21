import { BrowserProvider, Contract, getAddress, toQuantity } from 'ethers'
import { abi } from '../artifacts/LinkdropCampaign.json'
import { decodeLink, domainFor, receiveTypes } from '../shared/link.js'

const element = (id) => document.getElementById(id)
const action = element('action')
const status = element('status')
let account
let busy = false
let submittedHash

function showStatus(message, error = false) {
  status.textContent = message
  status.dataset.error = String(error)
}

async function connect(chainId) {
  if (!window.ethereum) throw new Error('Open this link in a browser with an Ethereum wallet.')
  const wallet = new BrowserProvider(window.ethereum, 'any')
  await wallet.send('eth_requestAccounts', [])
  const currentChain = BigInt(await wallet.send('eth_chainId', [])).toString()
  if (currentChain !== chainId) {
    try {
      await wallet.send('wallet_switchEthereumChain', [{ chainId: toQuantity(chainId) }])
    } catch {
      throw new Error(`Switch your wallet to chain ${chainId}, then try again.`)
    }
  }
  const provider = new BrowserProvider(window.ethereum, BigInt(chainId))
  const signer = await provider.getSigner()
  return { provider, signer, address: await signer.getAddress() }
}

function messageFor(error) {
  if (error.code === 'ACTION_REJECTED' || error.code === 4001) return 'The wallet request was cancelled.'
  switch (error.revert?.name) {
    case 'Expired': return 'This claim link has expired.'
    case 'AlreadyClaimed': return 'This link has already been claimed.'
    case 'InvalidCampaignSignature':
    case 'InvalidRecipientSignature': return 'The contract rejected the claim link or signature.'
    case 'ERC721IncorrectOwner':
    case 'ERC721NonexistentToken': return 'The NFT is no longer available from this campaign.'
    case 'ERC721InsufficientApproval': return 'The campaign does not have permission to transfer this NFT.'
    default: return error.shortMessage || error.message || 'The claim could not be completed.'
  }
}

function display(link) {
  element('token').textContent = `#${link.drop.tokenId}`
  element('collection').textContent = link.collection
  element('campaign').textContent = link.campaign
  element('chain').textContent = link.chainId
  element('expiry').textContent = new Date(Number(link.drop.deadline) * 1000).toLocaleString()
  element('details').hidden = false
  action.hidden = false
  showStatus('')
}

function resetAccount() {
  if (busy || submittedHash) return
  account = undefined
  element('wallet-row').hidden = true
  action.textContent = 'Connect wallet'
  showStatus('')
}

async function submit(link) {
  const { provider, signer, address } = account
  const chainId = BigInt(await provider.send('eth_chainId', [])).toString()
  if (chainId !== link.chainId) throw new Error(`Switch your wallet to chain ${link.chainId}.`)
  const [currentAddress] = await provider.send('eth_accounts', [])
  if (!currentAddress || getAddress(currentAddress) !== address) {
    throw new Error('Your wallet account changed. Reconnect the wallet to claim.')
  }

  const { linkId, tokenId, deadline } = link.drop
  const contract = new Contract(link.campaign, abi, signer)
  if (await contract.collection() !== link.collection) throw new Error('The collection does not match the campaign.')
  if (await contract.claimed(linkId)) throw new Error('This link has already been claimed.')
  const recipientSignature = await link.linkWallet.signTypedData(
    domainFor(link), receiveTypes, { ...link.drop, recipient: address },
  )
  const args = [linkId, tokenId, deadline, address, link.signature, recipientSignature]
  await contract.claim.staticCall(...args)

  showStatus('Confirm the claim in your wallet.')
  const transaction = await contract.claim(...args)
  submittedHash = transaction.hash
  showStatus(`Waiting for confirmation. Transaction ${submittedHash}`)
  await transaction.wait()
  action.textContent = 'Claimed'
  showStatus(`NFT #${tokenId} was sent to ${address}.`)
}

function start() {
  if (!location.hash) {
    showStatus('Open a claim link to get started.')
    return
  }
  let link
  try {
    link = decodeLink(location.hash)
  } catch {
    showStatus('This claim link is incomplete or invalid.', true)
    return
  }

  display(link)
  window.ethereum?.on?.('accountsChanged', resetAccount)
  window.ethereum?.on?.('chainChanged', resetAccount)
  action.addEventListener('click', async () => {
    busy = true
    action.disabled = true
    showStatus('')
    try {
      if (account) {
        await submit(link)
      } else {
        account = await connect(link.chainId)
        element('wallet').textContent = account.address
        element('wallet-row').hidden = false
        action.textContent = 'Claim NFT'
      }
    } catch (error) {
      if (submittedHash) {
        showStatus(`Check your wallet for transaction ${submittedHash}. Its confirmation could not be verified.`, true)
      } else {
        showStatus(messageFor(error), true)
        account = undefined
        element('wallet-row').hidden = true
        action.textContent = 'Connect wallet'
      }
    } finally {
      busy = false
      action.disabled = Boolean(submittedHash)
    }
  })
}

window.addEventListener('hashchange', () => location.reload())
start()
