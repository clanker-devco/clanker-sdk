import { describe, expect, test } from 'bun:test';
import {
  type Address,
  BlockNotFoundError,
  concatHex,
  ExecutionRevertedError,
  type Hex,
  HttpRequestError,
  InternalRpcError,
  TimeoutError,
  TransactionNotFoundError,
  TransactionReceiptNotFoundError,
  WaitForTransactionReceiptTimeoutError,
  zeroAddress,
} from 'viem';
import { ExternalClanker, type LaunchSnapshot } from '../../src/external/index.js';
import {
  BLOCK_HASH,
  CALLER,
  createPublicHarness,
  createStubAdapter,
  ERC8021_MARKER,
  launchLogs,
  makeRpcBlock,
  makeRpcLog,
  makeRpcReceipt,
  makeRpcTx,
  makeSnapshot,
  OTHER_BLOCK_HASH,
  OTHER_CALLER,
  OTHER_TARGET,
  prepareAndDeploy,
  RAW_DATA,
  REPLACEMENT_HASH,
  rpcError,
  setupDefaultClient,
  TAGGED_DATA,
  TARGET,
  type TestInput,
  TOKEN_A,
  TOKEN_B,
  TX_HASH,
} from './helpers.js';

const value = 123_456_789n;
const build = async () => ({ to: TARGET, data: RAW_DATA, value, expectedTokens: [TOKEN_A] });

describe('receipt', () => {
  test('returns ReceiptUnavailable when no receipt arrives in 120 seconds', async () => {
    const { client } = setupDefaultClient();
    const origSetTimeout = globalThis.setTimeout;
    const seenDelays: number[] = [];
    globalThis.setTimeout = ((
      fn: (...args: unknown[]) => void,
      delay?: number,
      ...args: unknown[]
    ) => {
      if (delay !== undefined) seenDelays.push(delay);
      if (delay === 120_000) {
        return origSetTimeout(fn, 5, ...args);
      }
      return origSetTimeout(fn, delay, ...args);
    }) as typeof setTimeout;

    try {
      const res = await client.waitForTransaction(TX_HASH, makeSnapshot());
      expect(res.error?.data.rawName).toBe('ReceiptUnavailable');
      expect(res.error?.data.type).toBe('unknown');
      expect(seenDelays).toContain(120_000);
    } finally {
      globalThis.setTimeout = origSetTimeout;
    }
  });

  test('returns ReceiptUnavailable when a receipt, transaction or adapter read fails', async () => {
    const deadRpc = setupDefaultClient({
      publicOverride: (req) => {
        if (req.method === 'eth_chainId') {
          throw new HttpRequestError({ url: 'http://stub', status: 503 });
        }
      },
    });
    const r1 = await deadRpc.client.waitForTransaction(TX_HASH, makeSnapshot());
    expect(r1.error?.data.rawName).toBe('ReceiptUnavailable');
    expect(r1.error?.data.type).toBe('unknown');

    const txReadFail = setupDefaultClient({
      publicOverride: (req) => {
        if (req.method === 'eth_getTransactionByHash') {
          throw new HttpRequestError({ url: 'http://stub', status: 500 });
        }
      },
    });
    txReadFail.pub.state.receipts.set(TX_HASH, makeRpcReceipt());
    const r2 = await txReadFail.client.waitForTransaction(TX_HASH, makeSnapshot());
    expect(r2.error?.data.rawName).toBe('ReceiptUnavailable');
    expect(r2.error?.data.type).toBe('unknown');

    for (const parserErr of [
      new HttpRequestError({ url: 'http://stub', status: 504 }),
      new BlockNotFoundError({ blockNumber: 100n }),
      new TransactionNotFoundError({ hash: TX_HASH }),
      new TransactionReceiptNotFoundError({ hash: TX_HASH }),
      new WaitForTransactionReceiptTimeoutError({ hash: TX_HASH }),
    ]) {
      const parserFail = setupDefaultClient({
        parse: async () => {
          throw parserErr;
        },
      });
      parserFail.pub.state.receipts.set(TX_HASH, makeRpcReceipt());
      parserFail.pub.state.txs.set(TX_HASH, makeRpcTx());
      const r3 = await parserFail.client.waitForTransaction(TX_HASH, makeSnapshot());
      expect(r3.error?.data.rawName).toBe('ReceiptUnavailable');
      expect(r3.error?.data.type).toBe('unknown');
    }
  });

  test('checks the receipt, the chain, the status and the adapter result', async () => {
    // Mismatched blockHash, blockNumber, tx.hash, and null blockHash give ReceiptUnavailable.
    const inconsistentTxs = [
      makeRpcTx({ blockHash: OTHER_BLOCK_HASH }),
      makeRpcTx({ blockNumber: 101n }),
      makeRpcTx({ hash: REPLACEMENT_HASH }),
      makeRpcTx({ blockHash: null, blockNumber: null }),
    ];
    for (const badTx of inconsistentTxs) {
      const { client, pub } = setupDefaultClient();
      pub.state.receipts.set(TX_HASH, makeRpcReceipt());
      pub.state.txs.set(TX_HASH, badTx);
      const res = await client.waitForTransaction(TX_HASH, makeSnapshot());
      expect(res.error?.data.rawName).toBe('ReceiptUnavailable');
      expect(res.error?.data.type).toBe('unknown');
    }

    // A receipt without a hash cannot name a mined transaction.
    const noHash = setupDefaultClient();
    noHash.pub.state.receipts.set(TX_HASH, { ...makeRpcReceipt(), transactionHash: null });
    noHash.pub.state.txs.set(TX_HASH, makeRpcTx());
    const noHashRes = await noHash.client.waitForTransaction(TX_HASH, makeSnapshot());
    expect(noHashRes.error?.data.rawName).toBe('ReceiptUnavailable');
    expect(noHashRes.error?.data.label).not.toContain('Mined hash');

    // Legacy transaction without tx.chainId uses checked network chain and succeeds.
    const legacy = setupDefaultClient();
    legacy.pub.state.receipts.set(TX_HASH, makeRpcReceipt());
    legacy.pub.state.txs.set(TX_HASH, makeRpcTx({ chainId: null, type: '0x0', v: '0x1b' }));
    const legacyRes = await legacy.client.waitForTransaction(TX_HASH, makeSnapshot());
    expect(legacyRes.error).toBeUndefined();

    // Unknown receipt status gives LaunchUnconfirmed.
    const unknownStatus = setupDefaultClient();
    unknownStatus.pub.state.receipts.set(TX_HASH, makeRpcReceipt({ status: null }));
    unknownStatus.pub.state.txs.set(TX_HASH, makeRpcTx());
    const statusRes = await unknownStatus.client.waitForTransaction(TX_HASH, makeSnapshot());
    expect(statusRes.error?.data.rawName).toBe('LaunchUnconfirmed');
    expect(statusRes.error?.data.label).toContain(TX_HASH);

    // Invalid parser outputs give LaunchUnconfirmed.
    for (const badOutput of [null, 'not-array', [zeroAddress], ['not-addr']]) {
      const badParser = setupDefaultClient({
        parse: async () => badOutput as never,
      });
      badParser.pub.state.receipts.set(TX_HASH, makeRpcReceipt());
      badParser.pub.state.txs.set(TX_HASH, makeRpcTx());
      const res = await badParser.client.waitForTransaction(TX_HASH, makeSnapshot());
      expect(res.error?.data.rawName).toBe('LaunchUnconfirmed');
      expect(res.error?.data.type).toBe('unknown');
    }
  });

  test('succeeds on a later wait after an error', async () => {
    let failTx = true;
    const { client, pub } = setupDefaultClient({
      publicOverride: (req) => {
        if (req.method === 'eth_getTransactionByHash' && failTx) {
          throw rpcError(-32603, 'internal');
        }
      },
    });
    pub.state.receipts.set(TX_HASH, makeRpcReceipt());
    pub.state.txs.set(TX_HASH, makeRpcTx());
    const sent = await prepareAndDeploy(client, { id: 'launch' });
    if (sent.error) throw sent.error;
    const first = await sent.waitForTransaction();
    expect(first.error?.data.rawName).toBe('ReceiptUnavailable');
    failTx = false;
    const second = await sent.waitForTransaction();
    expect(second.error).toBeUndefined();
    expect(await sent.waitForTransaction()).toBe(second);
  });
});

describe('mined transaction', () => {
  test('returns LaunchFailed when the launch reverts', async () => {
    const { client, pub } = setupDefaultClient();
    pub.state.receipts.set(TX_HASH, makeRpcReceipt({ status: '0x0' }));
    pub.state.txs.set(TX_HASH, makeRpcTx());

    const res = await client.waitForTransaction(TX_HASH, makeSnapshot());
    expect(res.error?.data.rawName).toBe('LaunchFailed');
    expect(res.error?.data.type).toBe('state');
    expect(res.error?.data.label).toContain(TX_HASH);
    expect(res.error?.data.label).toContain('Check wallet activity before you launch again.');
  });

  test('returns LaunchUnconfirmed when the sender, target, value or chain differs', async () => {
    const mismatches = [
      makeRpcTx({ from: OTHER_CALLER }),
      makeRpcTx({ to: OTHER_TARGET }),
      makeRpcTx({ to: null }),
      makeRpcTx({ value: 1n }),
      makeRpcTx({ chainId: 8453 }),
    ];
    for (const tx of mismatches) {
      const { client, pub } = setupDefaultClient();
      pub.state.receipts.set(TX_HASH, makeRpcReceipt());
      pub.state.txs.set(TX_HASH, tx);

      const res = await client.waitForTransaction(TX_HASH, makeSnapshot());
      expect(res.error?.data.rawName).toBe('LaunchUnconfirmed');
      expect(res.error?.data.type).toBe('unknown');
      expect(res.error?.data.label).toContain(TX_HASH);
    }
  });

  test('returns LaunchUnconfirmed without the full tagged call', async () => {
    const { client, pub } = setupDefaultClient();
    pub.state.receipts.set(TX_HASH, makeRpcReceipt());
    for (const input of [RAW_DATA, concatHex(['0x00', TAGGED_DATA])]) {
      pub.state.txs.set(TX_HASH, makeRpcTx({ input }));
      const res = await client.waitForTransaction(TX_HASH, makeSnapshot());
      expect(res.error?.data.rawName).toBe('LaunchUnconfirmed');
      expect(res.error?.data.type).toBe('unknown');
      expect(res.error?.data.label).toContain(TX_HASH);
    }
  });

  test('accepts extra bytes after the tagged call on both chains', async () => {
    const sepolia = setupDefaultClient({ chainId: 84532 });
    sepolia.pub.state.receipts.set(TX_HASH, makeRpcReceipt());
    sepolia.pub.state.txs.set(
      TX_HASH,
      makeRpcTx({ chainId: 84532, input: concatHex([TAGGED_DATA, '0xdeadbeef']) })
    );
    const resSepolia = await sepolia.client.waitForTransaction(
      TX_HASH,
      makeSnapshot({ chainId: 84532 })
    );
    expect(resSepolia.error).toBeUndefined();
    if (!resSepolia.error) {
      expect(resSepolia.txHash).toBe(TX_HASH);
      expect(resSepolia.addresses).toEqual([TOKEN_A]);
      expect(resSepolia.pages).toEqual([`https://clanker.world/clanker/testnet/${TOKEN_A}`]);
      expect(Object.isFrozen(resSepolia)).toBe(true);
      expect(Object.isFrozen(resSepolia.addresses)).toBe(true);
      expect(Object.isFrozen(resSepolia.pages)).toBe(true);
    }

    const baseMain = setupDefaultClient({ chainId: 8453 });
    baseMain.pub.state.receipts.set(TX_HASH, makeRpcReceipt());
    baseMain.pub.state.txs.set(
      TX_HASH,
      makeRpcTx({ chainId: 8453, input: concatHex([TAGGED_DATA, '0xcafe']) })
    );
    const resBase = await baseMain.client.waitForTransaction(
      TX_HASH,
      makeSnapshot({ chainId: 8453 })
    );
    expect(resBase.error).toBeUndefined();
    if (!resBase.error) {
      expect(resBase.pages).toEqual([`https://clanker.world/clanker/${TOKEN_A}`]);
    }
  });

  test('reports direct true for a launch to the launch contract', async () => {
    const { client, pub } = setupDefaultClient();
    pub.state.receipts.set(TX_HASH, makeRpcReceipt());
    pub.state.txs.set(TX_HASH, makeRpcTx());

    const res = await client.waitForTransaction(TX_HASH, makeSnapshot());
    expect(res.error).toBeUndefined();
    if (!res.error) expect(res.direct).toBe(true);
  });

  test('returns LaunchUnconfirmed when the predicted token has no event', async () => {
    const { client, pub, adp } = setupDefaultClient();
    pub.state.receipts.set(TX_HASH, makeRpcReceipt({ logs: [makeRpcLog(TARGET)] }));
    pub.state.txs.set(TX_HASH, makeRpcTx());
    const { error } = await client.waitForTransaction(TX_HASH, makeSnapshot());
    expect(error?.data.rawName).toBe('LaunchUnconfirmed');
    expect(adp.parseCount).toBe(0);
  });
});

describe('launch event', () => {
  test('returns LaunchUnconfirmed when the adapter finds no launch', async () => {
    const { client, pub } = setupDefaultClient({
      parse: async () => {
        throw new Error('Launch event is missing.');
      },
    });
    pub.state.receipts.set(TX_HASH, makeRpcReceipt());
    pub.state.txs.set(TX_HASH, makeRpcTx());

    const res = await client.waitForTransaction(TX_HASH, makeSnapshot());
    expect(res.error?.data.rawName).toBe('LaunchUnconfirmed');
    expect(res.error?.data.type).toBe('unknown');
    expect(res.error?.data.label).toContain(TX_HASH);
  });

  test('returns LaunchUnconfirmed when the tokens differ in count, value or order', async () => {
    const mismatchCases: Address[][] = [[], [TOKEN_B], [TOKEN_B, TOKEN_A], [TOKEN_A, TOKEN_B]];
    for (const parsedTokens of mismatchCases) {
      const expected =
        parsedTokens.length === 2 && parsedTokens[0] === TOKEN_B ? [TOKEN_A, TOKEN_B] : [TOKEN_A];
      const { client, pub } = setupDefaultClient({
        parse: async () => parsedTokens,
      });
      pub.state.receipts.set(TX_HASH, makeRpcReceipt());
      pub.state.txs.set(TX_HASH, makeRpcTx());

      const res = await client.waitForTransaction(
        TX_HASH,
        makeSnapshot({ expectedTokens: expected })
      );
      expect(res.error?.data.rawName).toBe('LaunchUnconfirmed');
      expect(res.error?.data.type).toBe('unknown');
    }
  });

  test('returns an error for unreadable tokens, an empty block hash and a wrong chain', async () => {
    const getter = setupDefaultClient({
      parse: () => {
        const out = [] as Address[];
        Object.defineProperty(out, 0, {
          enumerable: true,
          get() {
            throw new Error('bad');
          },
        });
        out.length = 1;
        return out;
      },
    });
    getter.pub.state.receipts.set(TX_HASH, makeRpcReceipt());
    getter.pub.state.txs.set(TX_HASH, makeRpcTx());
    const parsed = await getter.client.waitForTransaction(TX_HASH, makeSnapshot());
    expect(parsed.error?.data.rawName).toBe('LaunchUnconfirmed');

    const empty = setupDefaultClient();
    empty.pub.state.receipts.set(TX_HASH, makeRpcReceipt({ blockHash: '0x' }));
    empty.pub.state.txs.set(TX_HASH, makeRpcTx({ blockHash: '0x' }));
    const emptyRes = await empty.client.waitForTransaction(TX_HASH, makeSnapshot());
    expect(emptyRes.error?.data.rawName).toBe('ReceiptUnavailable');

    const wrong = setupDefaultClient({ publicChain: null });
    wrong.pub.state.chainId = 8453;
    const wrongRes = await wrong.client.waitForTransaction(TX_HASH, makeSnapshot());
    expect(wrongRes.error?.data.rawName).toBe('ReceiptUnavailable');
    expect(wrong.pub.stub.count('eth_getTransactionReceipt')).toBe(0);
  });

  test('treats a revert in the adapter as final, not as a network failure', async () => {
    const { client, pub } = setupDefaultClient({
      parse: () => {
        throw new ExecutionRevertedError({ cause: new InternalRpcError(new Error('rpc')) });
      },
    });
    pub.state.receipts.set(TX_HASH, makeRpcReceipt());
    pub.state.txs.set(TX_HASH, makeRpcTx());
    const res = await client.waitForTransaction(TX_HASH, makeSnapshot());
    expect(res.error?.data.rawName).toBe('LaunchUnconfirmed');
  });

  test('confirms two tokens only in the predicted order', async () => {
    const tokens = [TOKEN_A, TOKEN_B];
    for (const order of ['same', 'swapped'] as const) {
      const { client, pub } = setupDefaultClient({
        parse: () =>
          (order === 'same' ? tokens : [...tokens].reverse()).map(
            (a) => a.toLowerCase() as Address
          ),
      });
      const logs = tokens.map((token) => makeRpcLog(token));
      pub.state.receipts.set(TX_HASH, makeRpcReceipt({ logs }));
      pub.state.txs.set(TX_HASH, makeRpcTx());
      const res = await client.waitForTransaction(
        TX_HASH,
        makeSnapshot({ expectedTokens: tokens })
      );
      if (order === 'swapped') {
        expect(res.error?.data.rawName).toBe('LaunchUnconfirmed');
        continue;
      }
      if (res.error) throw res.error;
      expect(res.addresses).toEqual(tokens);
      expect(res.pages).toEqual(tokens.map((a) => `https://clanker.world/clanker/testnet/${a}`));
      expect(Object.isFrozen(res.addresses)).toBe(true);
    }
  });

  test('gives the adapter the caller, the chain, the target and the full receipt', async () => {
    const seen: unknown[] = [];
    const { client, pub } = setupDefaultClient({
      build: async (_input, { caller, chainId }) => {
        seen.push({ caller, chainId });
        return build();
      },
      parse: async (receipt, { caller, chainId, to }) => {
        seen.push({ caller, chainId, to, logs: receipt.logs.length });
        return [TOKEN_A];
      },
    });
    const sent = await prepareAndDeploy(client, { id: 'context' });
    if (sent.error) throw sent.error;
    pub.state.receipts.set(TX_HASH, makeRpcReceipt({ logs: launchLogs }));
    pub.state.txs.set(TX_HASH, makeRpcTx({ value }));
    expect((await sent.waitForTransaction()).error).toBeUndefined();
    expect(seen).toEqual([
      { caller: CALLER, chainId: 84532 },
      { caller: CALLER, chainId: 84532, to: TARGET, logs: 2 },
    ]);
  });
});

describe('wrapped launch', () => {
  // A bundler sends the launch to an EntryPoint, or the caller's delegated account calls itself.
  const senders = [
    { from: OTHER_CALLER, to: OTHER_TARGET },
    { from: CALLER, to: CALLER },
  ];
  const wrapped = senders.map((s) => makeRpcTx({ ...s, value: 0n, input: '0xdeadbeef' }));

  test('confirms with direct false when the contract and the token have events', async () => {
    for (const [i, sender] of senders.entries()) {
      const { client, pub, adp } = setupDefaultClient();
      pub.state.receipts.set(TX_HASH, makeRpcReceipt({ ...sender, logs: launchLogs }));
      pub.state.txs.set(TX_HASH, wrapped[i]);

      const res = await client.waitForTransaction(TX_HASH, makeSnapshot());
      expect(res.error).toBeUndefined();
      if (!res.error) {
        expect(res.txHash).toBe(TX_HASH);
        expect(res.addresses).toEqual([TOKEN_A]);
        expect(res.direct).toBe(false);
      }
      expect(adp.parseCount).toBe(1);
    }
  });

  test('returns LaunchUnconfirmed when one of the events is missing', async () => {
    const [targetLog, tokenLog] = launchLogs;
    for (const logs of [[], [makeRpcLog(OTHER_TARGET)], [targetLog], [tokenLog]]) {
      const { client, pub, adp } = setupDefaultClient();
      pub.state.receipts.set(
        TX_HASH,
        makeRpcReceipt({ from: OTHER_CALLER, to: OTHER_TARGET, logs })
      );
      pub.state.txs.set(TX_HASH, wrapped[0]);

      const res = await client.waitForTransaction(TX_HASH, makeSnapshot());
      expect(res.error?.data.rawName).toBe('LaunchUnconfirmed');
      expect(res.error?.data.type).toBe('unknown');
      expect(adp.parseCount).toBe(0);
    }
  });

  test('returns LaunchUnconfirmed when the transaction reverts', async () => {
    const { client, pub } = setupDefaultClient();
    pub.state.receipts.set(
      TX_HASH,
      makeRpcReceipt({ from: OTHER_CALLER, to: OTHER_TARGET, status: '0x0' })
    );
    pub.state.txs.set(TX_HASH, wrapped[0]);

    const res = await client.waitForTransaction(TX_HASH, makeSnapshot());
    expect(res.error?.data.rawName).toBe('LaunchUnconfirmed');
  });

  test('returns LaunchUnconfirmed when the adapter finds no launch or another token', async () => {
    const parsers = [
      async () => {
        throw new Error('No launch event for this caller.');
      },
      async () => [TOKEN_B],
    ];
    for (const parse of parsers) {
      const { client, pub } = setupDefaultClient({ parse });
      pub.state.receipts.set(
        TX_HASH,
        makeRpcReceipt({ from: OTHER_CALLER, to: OTHER_TARGET, logs: launchLogs })
      );
      pub.state.txs.set(TX_HASH, wrapped[0]);

      const res = await client.waitForTransaction(TX_HASH, makeSnapshot());
      expect(res.error?.data.rawName).toBe('LaunchUnconfirmed');
    }
  });

  test('gives the adapter the caller, not the sender of the transaction', async () => {
    const callers: Address[] = [];
    const { client, pub } = setupDefaultClient({
      parse: (_receipt, { caller }) => {
        callers.push(caller);
        return [TOKEN_A];
      },
    });
    pub.state.receipts.set(TX_HASH, makeRpcReceipt({ ...senders[0], logs: launchLogs }));
    pub.state.txs.set(TX_HASH, wrapped[0]);
    await client.waitForTransaction(TX_HASH, makeSnapshot());
    expect(callers).toEqual([CALLER]);
  });
});

describe('replacement', () => {
  test('confirms a valid replacement at its own hash and keeps the result', async () => {
    const { client, pub, adp } = setupDefaultClient();
    const pendingTx = makeRpcTx({
      hash: TX_HASH,
      blockHash: null,
      blockNumber: null,
      nonce: 7,
    });
    const replacementTx = makeRpcTx({
      hash: REPLACEMENT_HASH,
      blockHash: BLOCK_HASH,
      blockNumber: 101n,
      nonce: 7,
      input: concatHex([TAGGED_DATA, '0xbeef']),
    });
    pub.state.blockNumber = 101n;
    pub.state.txs.set(TX_HASH, pendingTx);
    pub.state.txs.set(REPLACEMENT_HASH, replacementTx);
    pub.state.receipts.set(
      REPLACEMENT_HASH,
      makeRpcReceipt({ transactionHash: REPLACEMENT_HASH, blockNumber: 101n })
    );
    pub.state.blocks.set(101n, makeRpcBlock(101n, [replacementTx]));

    const prepared = await client.getDeployTransaction({ id: 'launch' });
    const submitted = await client.deploy(prepared);
    expect(submitted.error).toBeUndefined();
    if (submitted.error) return;

    const first = await submitted.waitForTransaction();
    expect(first.error).toBeUndefined();
    if (!first.error) {
      expect(first.txHash).toBe(REPLACEMENT_HASH);
      expect(first.addresses).toEqual([TOKEN_A]);
      expect(Object.isFrozen(first)).toBe(true);
    }

    const reqCountBefore = pub.stub.requests.length;
    const parseCountBefore = adp.parseCount;
    const cached = await submitted.waitForTransaction();
    expect(cached).toBe(first);
    expect(pub.stub.requests.length).toBe(reqCountBefore);
    expect(adp.parseCount).toBe(parseCountBefore);

    const resumedDifferent = await client.waitForTransaction(
      REPLACEMENT_HASH,
      makeSnapshot({ expectedTokens: [TOKEN_B] })
    );
    expect(resumedDifferent.error?.data.rawName).toBe('LaunchUnconfirmed');
    expect(resumedDifferent.error?.data.type).toBe('unknown');
  });

  test('returns LaunchUnconfirmed for a cancellation or another call', async () => {
    const { client, pub } = setupDefaultClient();
    const pendingTx = makeRpcTx({
      hash: TX_HASH,
      blockHash: null,
      blockNumber: null,
      nonce: 7,
    });
    const cancelTx = makeRpcTx({
      hash: REPLACEMENT_HASH,
      blockHash: BLOCK_HASH,
      blockNumber: 102n,
      nonce: 7,
      to: CALLER,
      value: 0n,
      input: '0x',
    });
    pub.state.blockNumber = 102n;
    pub.state.txs.set(TX_HASH, pendingTx);
    pub.state.txs.set(REPLACEMENT_HASH, cancelTx);
    pub.state.receipts.set(
      REPLACEMENT_HASH,
      makeRpcReceipt({ transactionHash: REPLACEMENT_HASH, blockNumber: 102n, to: CALLER })
    );
    pub.state.blocks.set(102n, makeRpcBlock(102n, [cancelTx]));

    const res = await client.waitForTransaction(TX_HASH, makeSnapshot());
    expect(res.error?.data.rawName).toBe('LaunchUnconfirmed');
    expect(res.error?.data.type).toBe('unknown');
    expect(res.error?.data.label).toContain(REPLACEMENT_HASH);
  });

  test('gives the same result from a submission and from a saved launch', async () => {
    // Replacement with extra trailing bytes gives identical confirmation on wait and on resume.
    const extra = setupDefaultClient();
    const pendingTx = makeRpcTx({ hash: TX_HASH, blockHash: null, blockNumber: null, nonce: 7 });
    const extraTx = makeRpcTx({
      hash: REPLACEMENT_HASH,
      blockHash: BLOCK_HASH,
      blockNumber: 105n,
      nonce: 7,
      input: concatHex([TAGGED_DATA, '0x1234']),
    });
    extra.pub.state.blockNumber = 105n;
    extra.pub.state.txs.set(TX_HASH, pendingTx);
    extra.pub.state.txs.set(REPLACEMENT_HASH, extraTx);
    extra.pub.state.receipts.set(
      REPLACEMENT_HASH,
      makeRpcReceipt({ transactionHash: REPLACEMENT_HASH, blockNumber: 105n })
    );
    extra.pub.state.blocks.set(105n, makeRpcBlock(105n, [extraTx]));

    const snap = makeSnapshot();
    const waitRes = await extra.client.waitForTransaction(TX_HASH, snap);
    const resumeRes = await extra.client.waitForTransaction(REPLACEMENT_HASH, snap);
    expect(waitRes.error).toBeUndefined();
    expect(resumeRes.error).toBeUndefined();
    expect(waitRes).toEqual(resumeRes);

    // Reverted unrelated replacement gives LaunchUnconfirmed (not LaunchFailed) on both wait and resume.
    const revertedUnrelated = setupDefaultClient();
    const badReplacedTx = makeRpcTx({
      hash: REPLACEMENT_HASH,
      blockHash: BLOCK_HASH,
      blockNumber: 106n,
      nonce: 7,
      to: OTHER_TARGET,
      input: '0xdeadbeef',
    });
    revertedUnrelated.pub.state.blockNumber = 106n;
    revertedUnrelated.pub.state.txs.set(TX_HASH, pendingTx);
    revertedUnrelated.pub.state.txs.set(REPLACEMENT_HASH, badReplacedTx);
    revertedUnrelated.pub.state.receipts.set(
      REPLACEMENT_HASH,
      makeRpcReceipt({
        transactionHash: REPLACEMENT_HASH,
        blockNumber: 106n,
        to: OTHER_TARGET,
        status: '0x0',
      })
    );
    revertedUnrelated.pub.state.blocks.set(106n, makeRpcBlock(106n, [badReplacedTx]));

    const waitUnrelated = await revertedUnrelated.client.waitForTransaction(TX_HASH, snap);
    const resumeUnrelated = await revertedUnrelated.client.waitForTransaction(
      REPLACEMENT_HASH,
      snap
    );
    expect(waitUnrelated.error?.data.rawName).toBe('LaunchUnconfirmed');
    expect(waitUnrelated.error?.data.type).toBe('unknown');
    expect(waitUnrelated.error?.data.label).toContain(REPLACEMENT_HASH);
    expect(resumeUnrelated.error?.data.rawName).toBe('LaunchUnconfirmed');
    expect(resumeUnrelated.error?.data.type).toBe('unknown');

    // Cancellation gives LaunchUnconfirmed on both wait and resume.
    const cancelled = setupDefaultClient();
    const cancelTx = makeRpcTx({
      hash: REPLACEMENT_HASH,
      blockHash: BLOCK_HASH,
      blockNumber: 107n,
      nonce: 7,
      to: CALLER,
      value: 0n,
      input: '0x',
    });
    cancelled.pub.state.blockNumber = 107n;
    cancelled.pub.state.txs.set(TX_HASH, pendingTx);
    cancelled.pub.state.txs.set(REPLACEMENT_HASH, cancelTx);
    cancelled.pub.state.receipts.set(
      REPLACEMENT_HASH,
      makeRpcReceipt({ transactionHash: REPLACEMENT_HASH, blockNumber: 107n, to: CALLER })
    );
    cancelled.pub.state.blocks.set(107n, makeRpcBlock(107n, [cancelTx]));

    const waitCancel = await cancelled.client.waitForTransaction(TX_HASH, snap);
    const resumeCancel = await cancelled.client.waitForTransaction(REPLACEMENT_HASH, snap);
    expect(waitCancel.error?.data.rawName).toBe('LaunchUnconfirmed');
    expect(resumeCancel.error?.data.rawName).toBe('LaunchUnconfirmed');
  });

  test('keeps the mined hash for the next wait after a failed read', async () => {
    const origSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = ((fn: () => void, delay?: number, ...args: unknown[]) =>
      origSetTimeout(fn, delay === 120_000 ? 15 : delay, ...args)) as typeof setTimeout;
    try {
      for (const failure of ['parser', 'transaction'] as const) {
        let once = true;
        let wrongReceipt = false;
        const { client, pub, wal } = setupDefaultClient({
          publicOverride: (req) => {
            if (
              wrongReceipt &&
              req.method === 'eth_getTransactionReceipt' &&
              (req.params as unknown[])[0] === REPLACEMENT_HASH
            ) {
              return makeRpcReceipt({ transactionHash: TX_HASH, blockNumber: 101n });
            }
            if (
              failure === 'transaction' &&
              once &&
              req.method === 'eth_getTransactionByHash' &&
              (req.params as unknown[])[0] === REPLACEMENT_HASH
            ) {
              once = false;
              throw new TimeoutError({ body: {}, url: 'http://stub' });
            }
          },
          parse: () => {
            if (failure === 'parser' && once) {
              once = false;
              throw new TimeoutError({ body: {}, url: 'http://stub' });
            }
            return [TOKEN_A];
          },
        });
        const replacementTx = makeRpcTx({
          hash: REPLACEMENT_HASH,
          blockHash: BLOCK_HASH,
          blockNumber: 101n,
          nonce: 7,
        });
        pub.state.blockNumber = 101n;
        pub.state.txs.set(
          TX_HASH,
          makeRpcTx({ hash: TX_HASH, blockHash: null, blockNumber: null, nonce: 7 })
        );
        pub.state.txs.set(REPLACEMENT_HASH, replacementTx);
        pub.state.receipts.set(
          REPLACEMENT_HASH,
          makeRpcReceipt({ transactionHash: REPLACEMENT_HASH, blockNumber: 101n })
        );
        pub.state.blocks.set(101n, makeRpcBlock(101n, [replacementTx]));

        const sent = await prepareAndDeploy(client, { id: `speed-up-${failure}` });
        if (sent.error) throw sent.error;
        const first = await sent.waitForTransaction();
        expect(once).toBe(false);
        expect(first.error?.data.rawName).toBe('ReceiptUnavailable');
        expect(first.error?.data.label).toContain(REPLACEMENT_HASH);
        expect(first.error?.minedHash).toBe(REPLACEMENT_HASH);

        pub.state.txs.delete(TX_HASH);
        pub.state.blockNumber = 102n;
        // After a reload only the saved values are left, and the first hash is gone.
        const reloaded = new ExternalClanker<TestInput>({
          chainId: 84532,
          publicClient: pub.client,
          caller: CALLER,
          adapter: createStubAdapter<TestInput>().adapter,
          allowedTargets: [TARGET],
        });
        const lost = await reloaded.waitForTransaction(TX_HASH, { ...sent.request });
        expect(lost.error?.data.rawName).toBe('ReceiptUnavailable');
        expect(lost.error?.minedHash).toBeUndefined();
        const found = await reloaded.waitForTransaction(REPLACEMENT_HASH, { ...sent.request });
        expect(found.addresses).toEqual([TOKEN_A]);
        const minedReceipt = pub.state.receipts.get(REPLACEMENT_HASH);
        pub.state.receipts.delete(REPLACEMENT_HASH);
        const missing = await sent.waitForTransaction();
        expect(missing.error?.data.rawName).toBe('ReceiptUnavailable');
        expect(missing.error?.data.label).toContain(REPLACEMENT_HASH);
        if (minedReceipt) pub.state.receipts.set(REPLACEMENT_HASH, minedReceipt);
        wrongReceipt = true;
        const wrong = await sent.waitForTransaction();
        wrongReceipt = false;
        expect(wrong.error?.data.rawName).toBe('ReceiptUnavailable');
        expect(wrong.error?.data.label).toContain(REPLACEMENT_HASH);
        const retry = await sent.waitForTransaction();
        if (retry.error) throw retry.error;
        expect(retry.txHash).toBe(REPLACEMENT_HASH);
        expect(sent.txHash).toBe(TX_HASH);
        expect(wal.stub.count('eth_sendTransaction')).toBe(1);
      }
    } finally {
      globalThis.setTimeout = origSetTimeout;
    }
  });
});

describe('saved launch', () => {
  test('returns ReceiptUnavailable for an unknown hash', async () => {
    const { client } = setupDefaultClient({
      publicOverride: (req) => {
        if (req.method === 'eth_getTransactionReceipt') {
          throw new TransactionReceiptNotFoundError({ hash: TX_HASH });
        }
        if (req.method === 'eth_getTransactionByHash') {
          throw new TransactionNotFoundError({ hash: TX_HASH });
        }
      },
    });
    const origSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = ((
      fn: (...args: unknown[]) => void,
      delay?: number,
      ...args: unknown[]
    ) => origSetTimeout(fn, delay === 120_000 ? 15 : delay, ...args)) as typeof setTimeout;

    try {
      const res = await client.waitForTransaction(TX_HASH, makeSnapshot());
      expect(res.error?.data.rawName).toBe('ReceiptUnavailable');
      expect(res.error?.data.type).toBe('unknown');
    } finally {
      globalThis.setTimeout = origSetTimeout;
    }
  });

  test('confirms a saved launch after the site changes its builder codes', async () => {
    const pub = createPublicHarness();
    const clientWith = (builderCodes?: string[]) =>
      new ExternalClanker<TestInput>({
        chainId: 84532,
        publicClient: pub.client,
        caller: CALLER,
        adapter: createStubAdapter<TestInput>().adapter,
        allowedTargets: [TARGET],
        builderCodes,
      });
    const saved = { ...(await clientWith(['bc_old']).getDeployTransaction({ id: 'saved' })) };
    pub.state.receipts.set(TX_HASH, makeRpcReceipt());
    pub.state.txs.set(TX_HASH, makeRpcTx({ input: saved.data }));
    for (const codes of [['bc_new'], undefined]) {
      const confirmed = await clientWith(codes).waitForTransaction(TX_HASH, saved);
      expect(confirmed.addresses).toEqual([TOKEN_A]);
    }
  });

  test('rejects an invalid saved launch or hash with no reads', async () => {
    const { client, pub, wal } = setupDefaultClient({ allowedTargets: [TARGET] });

    const invalidHash = await client.waitForTransaction('0x1234' as Hex, makeSnapshot());
    expect(invalidHash.error?.data.rawName).toBe('LaunchUnconfirmed');
    expect(invalidHash.error?.data.type).toBe('unknown');

    const badSnapshots: unknown[] = [
      null,
      makeSnapshot({ chainId: 8453 }),
      makeSnapshot({ caller: zeroAddress }),
      makeSnapshot({ to: OTHER_TARGET }),
      makeSnapshot({ value: -1n }),
      makeSnapshot({ rawData: '0x123' as Hex }),
      makeSnapshot({ data: RAW_DATA }),
      makeSnapshot({ data: concatHex([TAGGED_DATA, '0x00']) }),
      // The tag of another app, without the Clanker code.
      makeSnapshot({ data: concatHex([RAW_DATA, '0x617070', '0x0300', `0x${ERC8021_MARKER}`]) }),
      makeSnapshot({ expectedTokens: [] }),
      makeSnapshot({ expectedTokens: [TOKEN_A, TOKEN_A] }),
      {
        get chainId() {
          throw new Error('bad getter');
        },
      },
    ];

    for (const snap of badSnapshots) {
      const res = await client.waitForTransaction(TX_HASH, snap as LaunchSnapshot);
      expect(res.error?.data.rawName).toBe('LaunchUnconfirmed');
      expect(res.error?.data.type).toBe('unknown');
    }

    expect(pub.stub.requests.length).toBe(0);
    expect(wal.stub.requests.length).toBe(0);
  });

  test('confirms a saved launch without a wallet call', async () => {
    // Wallet mode: never touches wallet even when wallet throws on every request.
    const walletMode = setupDefaultClient({
      walletOverride: () => {
        throw new Error('Wallet must not run during confirmation');
      },
    });
    walletMode.pub.state.receipts.set(TX_HASH, makeRpcReceipt({ from: OTHER_CALLER }));
    walletMode.pub.state.txs.set(TX_HASH, makeRpcTx({ from: OTHER_CALLER }));

    const walletRes = await walletMode.client.waitForTransaction(
      TX_HASH,
      makeSnapshot({
        caller: OTHER_CALLER,
        data: TAGGED_DATA.toUpperCase().replace(/^0X/, '0x') as Hex,
      })
    );
    expect(walletRes.error).toBeUndefined();
    expect(walletMode.wal.stub.requests.length).toBe(0);

    // Caller mode: snapshot caller must equal configured caller (case-insensitive).
    const callerMode = setupDefaultClient({ callerMode: true });
    callerMode.pub.state.receipts.set(TX_HASH, makeRpcReceipt());
    callerMode.pub.state.txs.set(TX_HASH, makeRpcTx());

    const wrongCaller = await callerMode.client.waitForTransaction(
      TX_HASH,
      makeSnapshot({ caller: OTHER_CALLER })
    );
    expect(wrongCaller.error?.data.rawName).toBe('LaunchUnconfirmed');
    expect(callerMode.pub.stub.requests.length).toBe(0);

    const sameCallerLower = await callerMode.client.waitForTransaction(
      TX_HASH,
      makeSnapshot({ caller: CALLER.toLowerCase() as Address })
    );
    expect(sameCallerLower.error).toBeUndefined();
  });

  test('rejects an uppercase data prefix', async () => {
    const { client, pub } = setupDefaultClient();
    const upper = `0X${TAGGED_DATA.slice(2)}` as Hex;
    const res = await client.waitForTransaction(TX_HASH, makeSnapshot({ data: upper }));
    expect(res.error?.data.rawName).toBe('LaunchUnconfirmed');
    expect(pub.stub.requests.length).toBe(0);
  });
});
