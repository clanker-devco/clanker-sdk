import { expect } from 'bun:test';
import {
  type Address,
  type Chain,
  type Client,
  concatHex,
  createClient,
  createPublicClient,
  createWalletClient,
  custom,
  type EIP1193Provider,
  getAddress,
  type Hex,
  maxUint256,
  numberToHex,
  type TransactionReceipt,
} from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { base, baseSepolia } from 'viem/chains';
import {
  ExternalClanker,
  type ExternalLaunchAdapter,
  type LaunchSnapshot,
} from '../../src/external/index.js';
import { ClankerError } from '../../src/utils/errors.js';

export const TAG: Hex = '0x62635f6c397a6c6170316c0b0080218021802180218021802180218021';
export const ERC8021_MARKER = '80218021802180218021802180218021';

export const CALLER: Address = getAddress('0xcafe00000000000000000000000000000000cafe');
export const OTHER_CALLER: Address = getAddress('0xbeef00000000000000000000000000000000beef');
export const TARGET: Address = getAddress('0xabcd00000000000000000000000000000000abcd');
export const OTHER_TARGET: Address = getAddress('0xdcba00000000000000000000000000000000dcba');
export const TOKEN_A: Address = getAddress('0xaaaa00000000000000000000000000000000aaaa');
export const TOKEN_B: Address = getAddress('0xbbbb00000000000000000000000000000000bbbb');

export const RAW_DATA: Hex = '0x12345678aabbccdd';
export const TAGGED_DATA: Hex = concatHex([RAW_DATA, TAG]);
export const TX_HASH: Hex = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
export const REPLACEMENT_HASH: Hex =
  '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
export const BLOCK_HASH: Hex = '0xcccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc';
export const OTHER_BLOCK_HASH: Hex =
  '0xdddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd';

const isToken = (address: unknown): address is Address =>
  address === TOKEN_A || address === TOKEN_B;

export type StubRequest = { method: string; params?: unknown };
export type RpcHandler = (req: StubRequest) => unknown | Promise<unknown>;

export type StubProvider = {
  provider: EIP1193Provider;
  requests: StubRequest[];
  count: (method: string) => number;
  clear: () => void;
};

export function createStubProvider(handler: RpcHandler): StubProvider {
  const requests: StubRequest[] = [];
  const provider = {
    async request(args: { method: string; params?: unknown }) {
      const req: StubRequest = { method: args.method, params: args.params };
      requests.push(req);
      return await handler(req);
    },
  } as unknown as EIP1193Provider;
  return {
    provider,
    requests,
    count: (method: string) => requests.filter((r) => r.method === method).length,
    clear: () => {
      requests.length = 0;
    },
  };
}

export function rpcError(code: number, message: string, data?: Hex) {
  const err = new Error(message) as Error & { code: number; data?: Hex };
  err.code = code;
  if (data !== undefined) err.data = data;
  return err;
}

export type RpcReceiptInput = {
  transactionHash?: Hex;
  blockHash?: Hex | null;
  blockNumber?: bigint | null;
  from?: Address;
  to?: Address | null;
  status?: Hex | string | null;
  logs?: ReturnType<typeof makeRpcLog>[];
};

/** A log in RPC shape. The stub adapter does not decode it: only the emitter matters. */
export function makeRpcLog(address: Address, overrides: { transactionHash?: Hex } = {}) {
  return {
    address,
    topics: [`0x${'11'.repeat(32)}`] as Hex[],
    data: '0x' as Hex,
    blockHash: BLOCK_HASH,
    blockNumber: numberToHex(100n),
    transactionHash: overrides.transactionHash ?? TX_HASH,
    transactionIndex: '0x0',
    logIndex: '0x0',
    removed: false,
  };
}

/** The events of a launch: one from the launch contract and one from the new token. */
export const launchLogs = [makeRpcLog(TARGET), makeRpcLog(TOKEN_A)];

export function makeRpcReceipt(overrides: RpcReceiptInput = {}) {
  const blockHash = overrides.blockHash === undefined ? BLOCK_HASH : overrides.blockHash;
  const blockNumber = overrides.blockNumber === undefined ? 100n : overrides.blockNumber;
  return {
    transactionHash: overrides.transactionHash ?? TX_HASH,
    blockHash,
    blockNumber: blockNumber === null ? null : numberToHex(blockNumber),
    transactionIndex: '0x0',
    from: overrides.from ?? CALLER,
    to: overrides.to === undefined ? TARGET : overrides.to,
    cumulativeGasUsed: '0x5208',
    gasUsed: '0x5208',
    effectiveGasPrice: '0x3b9aca00',
    contractAddress: null,
    logs: overrides.logs ?? [makeRpcLog(TOKEN_A, { transactionHash: overrides.transactionHash })],
    logsBloom: `0x${'00'.repeat(256)}`,
    status: overrides.status === undefined ? '0x1' : overrides.status,
    type: '0x2',
  };
}

export type RpcTxInput = {
  hash?: Hex;
  blockHash?: Hex | null;
  blockNumber?: bigint | null;
  from?: Address;
  to?: Address | null;
  value?: bigint;
  input?: Hex;
  chainId?: number | null;
  nonce?: number;
  type?: Hex;
  v?: Hex;
};

export function makeRpcTx(overrides: RpcTxInput = {}) {
  const blockHash = overrides.blockHash === undefined ? BLOCK_HASH : overrides.blockHash;
  const blockNumber = overrides.blockNumber === undefined ? 100n : overrides.blockNumber;
  const tx: Record<string, unknown> = {
    hash: overrides.hash ?? TX_HASH,
    blockHash,
    blockNumber: blockNumber === null ? null : numberToHex(blockNumber),
    transactionIndex: blockNumber === null ? null : '0x0',
    from: overrides.from ?? CALLER,
    to: overrides.to === undefined ? TARGET : overrides.to,
    value: numberToHex(overrides.value ?? 0n),
    input: overrides.input ?? TAGGED_DATA,
    nonce: numberToHex(overrides.nonce ?? 7),
    gas: '0x100000',
    maxFeePerGas: '0x77359400',
    maxPriorityFeePerGas: '0x3b9aca00',
    gasPrice: '0x77359400',
    type: overrides.type ?? '0x2',
    v: overrides.v ?? '0x0',
    r: '0x1111111111111111111111111111111111111111111111111111111111111111',
    s: '0x2222222222222222222222222222222222222222222222222222222222222222',
  };
  if (overrides.chainId !== null) {
    tx.chainId = numberToHex(overrides.chainId ?? 84532);
  }
  return tx;
}

export function makeRpcBlock(blockNumber: bigint, transactions: Record<string, unknown>[]) {
  return {
    number: numberToHex(blockNumber),
    hash: BLOCK_HASH,
    parentHash: OTHER_BLOCK_HASH,
    nonce: '0x0000000000000000',
    sha3Uncles: OTHER_BLOCK_HASH,
    logsBloom: `0x${'00'.repeat(256)}`,
    transactionsRoot: OTHER_BLOCK_HASH,
    stateRoot: OTHER_BLOCK_HASH,
    receiptsRoot: OTHER_BLOCK_HASH,
    miner: TARGET,
    difficulty: '0x0',
    totalDifficulty: '0x0',
    extraData: '0x',
    size: '0x100',
    gasLimit: '0x1c9c380',
    gasUsed: '0x5208',
    timestamp: '0x67000000',
    baseFeePerGas: '0x3b9aca00',
    transactions,
    uncles: [],
  };
}

export type PublicState = {
  chainId: number;
  blockNumber: bigint;
  gasEstimate: bigint;
  balance: bigint;
  callResult: Hex;
  code: Hex;
  /** Tokens that exist. A predicted token has no code before its launch. */
  launchedTokens: Set<Address>;
  receipts: Map<string, Record<string, unknown> | null>;
  txs: Map<string, Record<string, unknown> | null>;
  blocks: Map<bigint, Record<string, unknown>>;
  override?: (req: StubRequest) => unknown | Promise<unknown>;
};

export type PublicHarness = {
  client: Client;
  stub: StubProvider;
  state: PublicState;
};

export function createPublicHarness(
  options: {
    chainId?: number;
    clientChain?: Chain | null;
    pollingInterval?: number;
    override?: (req: StubRequest) => unknown | Promise<unknown>;
  } = {}
): PublicHarness {
  const state: PublicState = {
    chainId: options.chainId ?? 84532,
    blockNumber: 100n,
    gasEstimate: 250_000n,
    balance: maxUint256,
    callResult: '0x',
    code: '0x6080',
    launchedTokens: new Set(),
    receipts: new Map(),
    txs: new Map(),
    blocks: new Map(),
    override: options.override,
  };
  const stub = createStubProvider(async (req) => {
    if (state.override) {
      const handled = await state.override(req);
      if (handled !== undefined) return handled;
    }
    const params = (req.params ?? []) as unknown[];
    switch (req.method) {
      case 'eth_chainId':
        return numberToHex(state.chainId);
      case 'eth_blockNumber':
        return numberToHex(state.blockNumber);
      case 'eth_call':
        return state.callResult;
      case 'eth_estimateGas':
        return numberToHex(state.gasEstimate);
      case 'eth_getBalance':
        return numberToHex(state.balance);
      case 'eth_getCode':
        return isToken(params[0]) && !state.launchedTokens.has(params[0]) ? '0x' : state.code;
      case 'eth_getTransactionReceipt': {
        const hash = String(params[0] ?? '').toLowerCase();
        return state.receipts.get(hash) ?? null;
      }
      case 'eth_getTransactionByHash': {
        const hash = String(params[0] ?? '').toLowerCase();
        return state.txs.get(hash) ?? null;
      }
      case 'eth_getBlockByNumber': {
        const tag = params[0];
        const num = tag === 'latest' ? state.blockNumber : BigInt(String(tag));
        return state.blocks.get(num) ?? makeRpcBlock(num, []);
      }
      case 'eth_getTransactionCount':
        return '0x7';
      case 'eth_maxPriorityFeePerGas':
        return '0x3b9aca00';
      case 'eth_gasPrice':
        return '0x77359400';
      default:
        throw rpcError(-32601, `Unexpected public RPC method: ${req.method}`);
    }
  });
  const chain =
    options.clientChain === null
      ? undefined
      : (options.clientChain ?? (state.chainId === 8453 ? base : baseSepolia));
  const client = createPublicClient({
    chain,
    pollingInterval: options.pollingInterval ?? 10,
    transport: custom(stub.provider, { retryCount: 0 }),
  });
  return { client, stub, state };
}

export type WalletState = {
  chainId: number;
  accounts: Address[];
  nextHash: Hex;
  override?: (req: StubRequest) => unknown | Promise<unknown>;
};

export type WalletHarness = {
  client: Client;
  stub: StubProvider;
  state: WalletState;
};

export function createWalletHarness(
  options: {
    chainId?: number;
    clientChain?: Chain | null;
    account?: Address | ReturnType<typeof privateKeyToAccount> | null;
    accounts?: Address[];
    dataSuffix?: Hex;
    override?: (req: StubRequest) => unknown | Promise<unknown>;
  } = {}
): WalletHarness {
  const state: WalletState = {
    chainId: options.chainId ?? 84532,
    accounts: options.accounts ?? [CALLER],
    nextHash: TX_HASH,
    override: options.override,
  };
  const stub = createStubProvider(async (req) => {
    if (state.override) {
      const handled = await state.override(req);
      if (handled !== undefined) return handled;
    }
    switch (req.method) {
      case 'eth_chainId':
        return numberToHex(state.chainId);
      case 'eth_accounts':
        return state.accounts;
      case 'eth_sendTransaction':
      case 'wallet_sendTransaction':
      case 'eth_sendRawTransaction':
        return state.nextHash;
      case 'eth_getTransactionCount':
        return '0x7';
      case 'eth_estimateGas':
        return numberToHex(250_000n);
      case 'eth_getBlockByNumber':
        return makeRpcBlock(100n, []);
      case 'eth_maxPriorityFeePerGas':
        return '0x3b9aca00';
      case 'eth_gasPrice':
        return '0x77359400';
      case 'eth_feeHistory':
        return {
          baseFeePerGas: ['0x3b9aca00', '0x3b9aca00'],
          gasUsedRatio: [0.5],
          oldestBlock: '0x64',
          reward: [['0x3b9aca00']],
        };
      default:
        throw rpcError(-32601, `Unexpected wallet RPC method: ${req.method}`);
    }
  });
  const chain =
    options.clientChain === null
      ? undefined
      : (options.clientChain ?? (state.chainId === 8453 ? base : baseSepolia));
  const account = options.account === null ? undefined : (options.account ?? CALLER);
  const client = createWalletClient({
    account,
    chain,
    dataSuffix: options.dataSuffix,
    transport: custom(stub.provider),
  });
  return { client, stub, state };
}

export function createPlainClient(
  handler: RpcHandler,
  chain?: Chain
): { client: Client; stub: StubProvider } {
  const stub = createStubProvider(handler);
  const client = createClient({
    chain,
    pollingInterval: 10,
    transport: custom(stub.provider, { retryCount: 0 }),
  });
  return { client, stub };
}

export function makeLocalAccount() {
  return privateKeyToAccount(generatePrivateKey());
}

export type TestInput = {
  id: string;
  to?: Address;
  data?: Hex;
  value?: bigint;
  expectedTokens?: readonly Address[];
};

export function createStubAdapter<Input = TestInput>(
  options: {
    build?: (
      input: Input,
      context: Parameters<ExternalLaunchAdapter<Input>['buildLaunch']>[1]
    ) => ReturnType<ExternalLaunchAdapter<Input>['buildLaunch']>;
    parse?: (
      receipt: TransactionReceipt,
      context: Parameters<ExternalLaunchAdapter<Input>['parseLaunchReceipt']>[1]
    ) => ReturnType<ExternalLaunchAdapter<Input>['parseLaunchReceipt']>;
  } = {}
) {
  let buildCount = 0;
  let parseCount = 0;
  const adapter: ExternalLaunchAdapter<Input> = {
    async buildLaunch(input, context) {
      buildCount += 1;
      if (options.build) return await options.build(input, context);
      const item = (typeof input === 'object' && input !== null ? input : {}) as Partial<TestInput>;
      return {
        to: item.to ?? TARGET,
        data: item.data ?? RAW_DATA,
        value: item.value ?? 0n,
        expectedTokens: item.expectedTokens ?? [TOKEN_A],
      };
    },
    async parseLaunchReceipt(receipt, context) {
      parseCount += 1;
      if (options.parse) return await options.parse(receipt, context);
      return [TOKEN_A];
    },
  };
  return {
    adapter,
    get buildCount() {
      return buildCount;
    },
    get parseCount() {
      return parseCount;
    },
    resetCounts() {
      buildCount = 0;
      parseCount = 0;
    },
  };
}

export function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

export function setupDefaultClient(
  options: {
    chainId?: 8453 | 84532;
    callerMode?: boolean;
    allowedTargets?: readonly Address[];
    publicOverride?: (req: StubRequest) => unknown | Promise<unknown>;
    walletOverride?: (req: StubRequest) => unknown | Promise<unknown>;
    walletAccount?: Address | ReturnType<typeof privateKeyToAccount> | null;
    walletAccounts?: Address[];
    walletChain?: Chain | null;
    publicChain?: Chain | null;
    walletDataSuffix?: Hex;
    build?: NonNullable<Parameters<typeof createStubAdapter<TestInput>>[0]>['build'];
    parse?: NonNullable<Parameters<typeof createStubAdapter<TestInput>>[0]>['parse'];
  } = {}
): {
  client: ExternalClanker<TestInput>;
  pub: PublicHarness;
  wal: WalletHarness;
  adp: ReturnType<typeof createStubAdapter<TestInput>>;
} {
  const chainId = options.chainId ?? 84532;
  const pub = createPublicHarness({
    chainId,
    clientChain: options.publicChain,
    override: options.publicOverride,
  });
  const wal = createWalletHarness({
    chainId,
    clientChain: options.walletChain,
    account: options.walletAccount,
    accounts: options.walletAccounts,
    dataSuffix: options.walletDataSuffix,
    override: options.walletOverride,
  });
  const adp = createStubAdapter<TestInput>({
    build: options.build,
    parse: options.parse,
  });
  const allowedTargets = options.allowedTargets ?? [TARGET, OTHER_TARGET];
  const client = options.callerMode
    ? new ExternalClanker<TestInput>({
        chainId,
        publicClient: pub.client,
        caller: CALLER,
        adapter: adp.adapter,
        allowedTargets,
      })
    : new ExternalClanker<TestInput>({
        chainId,
        publicClient: pub.client,
        wallet: wal.client,
        adapter: adp.adapter,
        allowedTargets,
      });
  return { client, pub, wal, adp };
}

export const prepareAndSimulate = async <Input>(client: ExternalClanker<Input>, input: Input) =>
  client.deploySimulate(await client.getDeployTransaction(input));

export const prepareAndDeploy = async <Input>(client: ExternalClanker<Input>, input: Input) =>
  client.deploy(await client.getDeployTransaction(input));

export async function rejectError(promise: Promise<unknown>): Promise<ClankerError> {
  try {
    await promise;
  } catch (err) {
    expect(err).toBeInstanceOf(ClankerError);
    return err as ClankerError;
  }
  throw new Error('Expected promise to reject');
}

export function makeSnapshot(overrides: Partial<LaunchSnapshot> = {}): LaunchSnapshot {
  return {
    chainId: 84532,
    caller: CALLER,
    to: TARGET,
    value: 0n,
    rawData: RAW_DATA,
    data: TAGGED_DATA,
    expectedTokens: [TOKEN_A],
    ...overrides,
  };
}

export function sendMethodCount(wal: ReturnType<typeof createWalletHarness>) {
  return (
    wal.stub.count('eth_sendTransaction') +
    wal.stub.count('wallet_sendTransaction') +
    wal.stub.count('eth_sendRawTransaction')
  );
}
