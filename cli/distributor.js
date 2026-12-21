import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { getAddress, isHexString, Signature, TypedDataEncoder, verifyTypedData } from 'ethers'
import { dropTypes } from '../shared/link.js'

export async function getDistributor(provider, { dev, account, keystore, rpc, 'password-file': passwordFile }, chainId) {
  if (dev) {
    if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(rpc).hostname) || chainId !== '31337') {
      throw new Error('--dev requires a loopback RPC and chain ID 31337.')
    }
    const signer = await provider.getSigner(0)
    return {
      address: await signer.getAddress(),
      send: async (transaction) => (await signer.sendTransaction(transaction)).hash,
      signDrop: (domain, drop) => signer.signTypedData(domain, dropTypes, drop),
    }
  }

  const walletArgs = account ? ['--account', account] : ['--keystore', keystore]
  if (passwordFile) walletArgs.push('--password-file', passwordFile)
  const env = { ...process.env, ETH_RPC_URL: rpc }
  for (const name of ['ETH_FROM', 'ETH_KEYSTORE', 'ETH_KEYSTORE_ACCOUNT', 'ETH_PASSWORD', 'LINKDROP_OWNER_KEY']) {
    delete env[name]
  }

  async function cast(args) {
    const child = spawn('cast', args, { env, stdio: ['inherit', 'pipe', 'inherit'] })
    let stdout = ''
    child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk })
    const [code] = await once(child, 'close')
    if (code !== 0) throw new Error(`Cast ${args[0]} failed. Check its output above.`)
    return stdout.trim()
  }

  const address = getAddress(await cast(['wallet', 'address', '--color', 'never', ...walletArgs]))
  return {
    address,
    async send({ to, data }) {
      const target = to ? ['--data', data, to] : ['--create', data]
      const hash = await cast([
        'send', '--color', 'never', '--async', '--chain', chainId, '--from', address, '--value', '0',
        ...walletArgs, ...target,
      ])
      if (!isHexString(hash, 32)) throw new Error('Cast did not return a transaction hash.')
      return hash
    },
    async signDrop(domain, drop) {
      const payload = JSON.stringify(TypedDataEncoder.getPayload(domain, dropTypes, drop))
      const result = await cast(['wallet', 'sign', '--color', 'never', '--data', ...walletArgs, payload])
      const signature = Signature.from(result).serialized
      if (verifyTypedData(domain, dropTypes, drop, signature) !== address) {
        throw new Error('Cast returned a signature from a different account.')
      }
      return signature
    },
  }
}
