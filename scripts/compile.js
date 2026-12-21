import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { basename } from 'node:path'
import solc from 'solc'

const root = new URL('../', import.meta.url)
const sources = {}
for (const directory of ['contracts', 'test/fixtures']) {
  for (const name of await readdir(new URL(`${directory}/`, root))) {
    if (!name.endsWith('.sol')) continue
    const path = `${directory}/${name}`
    sources[path] = { content: await readFile(new URL(path, root), 'utf8') }
  }
}

const input = {
  language: 'Solidity',
  sources,
  settings: {
    evmVersion: 'cancun',
    optimizer: { enabled: true, runs: 200 },
    outputSelection: { '*': { '*': ['abi', 'evm.bytecode.object'] } },
  },
}

const output = JSON.parse(solc.compile(JSON.stringify(input), {
  import: (path) => {
    if (!path.startsWith('@openzeppelin/contracts/')) return { error: `Unsupported import: ${path}` }
    return { contents: readFileSync(new URL(`node_modules/${path}`, root), 'utf8') }
  },
}))

for (const diagnostic of output.errors ?? []) {
  console.error(diagnostic.formattedMessage)
}
if (output.errors?.some(({ severity }) => severity === 'error')) process.exit(1)

const artifacts = new URL('artifacts/', root)
await mkdir(artifacts, { recursive: true })
for (const path of Object.keys(sources)) {
  const name = basename(path, '.sol')
  const { abi, evm } = output.contracts[path][name]
  const artifact = { abi, bytecode: `0x${evm.bytecode.object}` }
  await writeFile(new URL(`${name}.json`, artifacts), JSON.stringify(artifact, null, 2) + '\n')
}
