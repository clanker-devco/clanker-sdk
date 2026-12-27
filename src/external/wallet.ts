import {
  type Address,
  type Client,
  getAddress,
  type Hex,
  isAddress,
  isAddressEqual,
  isHash,
  type LocalAccount,
  numberToHex,
} from 'viem';
import type { SmartAccount } from 'viem/account-abstraction';
import { getAddresses, getChainId, prepareTransactionRequest, sendTransaction } from 'viem/actions';
import { getAction } from 'viem/utils';
import { CHAINS } from './config.js';
import {
  CHECK_WALLET,
  isAccountUnsupported,
  isMethodUnsupported,
  isNetworkError,
  launchError,
  networkError,
  sendError,
  simulationError,
} from './errors.js';
import type { LaunchSnapshot } from './types.js';

export async function isOnChain(client: Client, chainId: number) {
  if (client.chain && client.chain.id !== chainId) return false;
  // A Privy smart wallet can change its chain, and only its own `getChainId` knows the new one.
  return (await getAction(client, getChainId, 'getChainId')({})) === chainId;
}

export async function requireChain(client: Client, chainId: number, label: string) {
  const onChain = await isOnChain(client, chainId).catch((cause) => {
    throw networkError(cause);
  });
  if (!onChain) throw launchError('ChainMismatch', label);
}

/** Rejects a wallet that cannot send a launch, or that can send it twice. */
export function requireWallet(wallet: Client | undefined) {
  if (!wallet) throw launchError('WalletRequired', 'Connect a wallet to send the launch.');
  const isBrowserWallet = !wallet.account || wallet.account.type === 'json-rpc';
  if (isBrowserWallet && wallet.transport?.type === 'fallback')
    throw launchError(
      'WalletRequired',
      'Use a wallet client with one transport. A fallback transport can send the launch twice.'
    );
  return wallet;
}

/** Returns the account of the wallet client if it is connected, or else the first account. */
export async function activeAccount(wallet: Client): Promise<Address> {
  const { account } = wallet;
  // A bundler does not know the accounts.
  if (account?.type === 'smart') return getAddress(account.address);
  const addresses = await getAddresses(wallet).catch((cause) => {
    if (isNetworkError(cause)) throw networkError(cause);
    throw launchError(
      'AccountMismatch',
      'The wallet did not return its account. Connect it again.',
      { cause }
    );
  });
  const active = addresses.find(
    (address) => isAddress(address) && (!account || isAddressEqual(address, account.address))
  );
  if (!active) throw launchError('AccountMismatch', 'Connect the account that sends the launch.');
  return getAddress(active);
}

/**
 * Sends the launch once. `recheck` runs before a second wallet step, because the user can change
 * the account or the chain during the first one.
 */
export async function sendLaunch(
  wallet: Client,
  launch: LaunchSnapshot,
  recheck: () => Promise<void>
): Promise<Hex> {
  const txHash = await sendFromAccount(wallet, launch, recheck);
  if (!isHash(txHash))
    throw launchError(
      'SendUncertain',
      `The wallet returned no valid transaction hash. ${CHECK_WALLET}`
    );
  return txHash;
}

function sendFromAccount(wallet: Client, launch: LaunchSnapshot, recheck: () => Promise<void>) {
  const { account } = wallet;
  if (account?.type === 'smart') return sendFromSmartAccount(wallet, account, launch);
  if (account?.type !== 'local') return sendFromWallet(wallet, launch, recheck);
  return sendFromLocalAccount(wallet, account, launch, recheck);
}

/** Smart account libraries give the client their own `sendTransaction`, which uses a bundler. */
const sendWithClient = (wallet: Client, transaction: object) =>
  getAction(
    wallet,
    sendTransaction,
    'sendTransaction'
  )(transaction as Parameters<typeof sendTransaction>[1]);

async function sendFromSmartAccount(
  wallet: Client,
  account: SmartAccount,
  { to, data, value, chainId }: LaunchSnapshot
) {
  const { chain } = CHAINS[chainId];
  try {
    return await sendWithClient(wallet, { account, chain, to, data, value });
  } catch (error) {
    if (!isAccountUnsupported(error)) throw sendError(error);
    throw launchError(
      'AccountMismatch',
      'This smart account client cannot send. Use a client with its own sendTransaction.',
      { cause: error }
    );
  }
}

async function sendFromLocalAccount(
  wallet: Client,
  account: LocalAccount,
  launch: LaunchSnapshot,
  recheck: () => Promise<void>
) {
  const { to, data, value } = launch;
  const { chain } = CHAINS[launch.chainId];
  const prepared = await prepareTransactionRequest(wallet, {
    account,
    chain,
    to,
    data,
    value,
  }).catch((cause) => {
    throw simulationError(cause);
  });
  const request = {
    ...prepared,
    // The node can fill the request, so do not sign the chain that it returned.
    chainId: chain.id,
    // The launch can use more gas than the estimate block. The other clients use the same margin.
    gas: (prepared.gas * 12n) / 10n,
    // A nonce manager gives the nonce at the send, so a failure before it leaves no gap. Without a
    // manager, two launches at the same time get the same nonce.
    nonce: account.nonceManager ? undefined : prepared.nonce,
  };
  await recheck();
  try {
    // The call already has the tag, so the empty suffix stops a second one from the client.
    return await sendWithClient(wallet, { ...request, account, chain, dataSuffix: '0x' });
  } catch (error) {
    throw sendError(error);
  }
}

/** Uses raw requests: `sendTransaction` of viem can repeat a request that already sent a launch. */
async function sendFromWallet(
  wallet: Client,
  { caller, to, data, value, chainId }: LaunchSnapshot,
  recheck: () => Promise<void>
) {
  const transaction = {
    from: caller,
    to,
    data,
    value: numberToHex(value),
    chainId: numberToHex(chainId),
  };
  const send = (method: 'eth_sendTransaction' | 'wallet_sendTransaction') =>
    wallet.request({ method, params: [transaction] }, { retryCount: 0 });
  try {
    return await send('eth_sendTransaction');
  } catch (error) {
    if (!isMethodUnsupported(error)) throw sendError(error);
  }
  await recheck();
  try {
    return await send('wallet_sendTransaction');
  } catch (error) {
    throw sendError(error);
  }
}
