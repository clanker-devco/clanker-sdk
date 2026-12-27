import {
  type Hex,
  isAddressEqual,
  isHash,
  type PublicClient,
  type Transaction,
  type TransactionReceipt,
} from 'viem';
import { CHAINS, launchTokens } from './config.js';
import { CHECK_WALLET, isReadUnavailable, launchError, toLaunchError } from './errors.js';
import type { ConfirmedLaunch, ExternalLaunchAdapter, LaunchSnapshot } from './types.js';
import { isOnChain } from './wallet.js';

type LaunchReader<Input> = { publicClient: PublicClient; adapter: ExternalLaunchAdapter<Input> };

const RECEIPT_TIMEOUT = 120_000;

const minedNote = (hash: Hex) => `Mined hash: ${hash}.`;
const unavailable = ({ transactionHash }: TransactionReceipt, label: string, cause?: unknown) =>
  launchError('ReceiptUnavailable', `${label} ${minedNote(transactionHash)} Check again.`, {
    cause,
  });
const unconfirmed = ({ transactionHash }: TransactionReceipt, label: string, cause?: unknown) =>
  launchError(
    'LaunchUnconfirmed',
    `${label} ${minedNote(transactionHash)} Do not launch again before you inspect it.`,
    { cause }
  );

/**
 * Waits for the receipt. A wallet speed-up mines another hash and the first one can disappear, so
 * pass `minedHash` when an earlier wait found it.
 */
export async function getLaunchReceipt(
  publicClient: PublicClient,
  { chainId, txHash, minedHash }: { chainId: number; txHash: Hex; minedHash?: Hex }
) {
  const known = minedHash ? ` ${minedNote(minedHash)}` : '';
  try {
    if (!(await isOnChain(publicClient, chainId)))
      throw launchError(
        'ReceiptUnavailable',
        `The public client is not on the launch chain.${known}`
      );
    if (minedHash) {
      const receipt = await publicClient
        .getTransactionReceipt({ hash: minedHash })
        .catch(() => undefined);
      if (receipt?.transactionHash === minedHash) return receipt;
    }
    const receipt = await publicClient.waitForTransactionReceipt({
      hash: txHash,
      timeout: RECEIPT_TIMEOUT,
    });
    if (!isHash(receipt.transactionHash)) throw new Error('The receipt has no transaction hash.');
    return receipt;
  } catch (error) {
    const label = `The receipt is not available.${known} Keep the hash and check again.`;
    throw toLaunchError(error, 'ReceiptUnavailable', label);
  }
}

/** Checks that the mined transaction is the reviewed launch and that the tokens exist. */
export async function confirmLaunch<Input>(
  receipt: TransactionReceipt,
  launch: LaunchSnapshot,
  reader: LaunchReader<Input>
): Promise<ConfirmedLaunch> {
  const tx = await getMinedTransaction(receipt, reader.publicClient);
  // A smart wallet or a delegated account runs the launch through its own contract. Then the
  // transaction cannot show the reviewed call, and only the events prove the launch.
  const direct =
    isAddressEqual(tx.from, launch.caller) && tx.to !== null && isAddressEqual(tx.to, launch.to);
  checkTransaction(receipt, launch, { tx, direct });
  const addresses = await readLaunchedTokens(receipt, launch, reader);
  const { tokenPage } = CHAINS[launch.chainId];
  return Object.freeze({
    txHash: receipt.transactionHash,
    addresses,
    pages: Object.freeze(addresses.map((address) => `${tokenPage}${address}`)),
    direct,
  });
}

async function getMinedTransaction(receipt: TransactionReceipt, publicClient: PublicClient) {
  const { transactionHash: hash, blockHash, blockNumber } = receipt;
  const tx = await publicClient.getTransaction({ hash }).catch((cause) => {
    throw unavailable(receipt, 'A network read failed.', cause);
  });
  // Two nodes behind one RPC URL can answer from different blocks.
  const isConsistent =
    isHash(blockHash) &&
    tx.hash === hash &&
    tx.blockHash === blockHash &&
    tx.blockNumber === blockNumber;
  if (!isConsistent) throw unavailable(receipt, 'The network returned inconsistent data.');
  return tx;
}

/** A wallet can add its own bytes after the tagged call. */
const isReviewedCall = (tx: Transaction, launch: LaunchSnapshot) =>
  tx.value === launch.value && tx.input.toLowerCase().startsWith(launch.data.toLowerCase());

function checkTransaction(
  receipt: TransactionReceipt,
  launch: LaunchSnapshot,
  { tx, direct }: { tx: Transaction; direct: boolean }
) {
  const isOtherChain = tx.chainId !== undefined && tx.chainId !== launch.chainId;
  if (isOtherChain || (direct && !isReviewedCall(tx, launch)))
    throw unconfirmed(receipt, 'The mined transaction differs from the reviewed launch.');
  if (receipt.status === 'reverted') {
    if (!direct)
      throw unconfirmed(receipt, 'The mined transaction reverted and is not the reviewed call.');
    // A second attempt reverts when an earlier one is the launch.
    throw launchError(
      'LaunchFailed',
      `The launch transaction reverted. ${minedNote(receipt.transactionHash)} ${CHECK_WALLET}`
    );
  }
  if (receipt.status !== 'success')
    throw unconfirmed(receipt, 'The receipt has an unknown status.');
  // A new token emits its mint. A wrapped transaction can hold the launches of other users too, so it
  // also needs an event from the launch contract.
  const expected = direct ? launch.expectedTokens : [launch.to, ...launch.expectedTokens];
  const emitters = new Set(receipt.logs.map((log) => log.address.toLowerCase()));
  if (!expected.every((address) => emitters.has(address.toLowerCase())))
    throw unconfirmed(receipt, 'The mined transaction has no event of the predicted launch.');
}

/** The adapter reads the launch event, so it proves that the caller launched these tokens. */
async function readLaunchedTokens<Input>(
  receipt: TransactionReceipt,
  { caller, chainId, to, expectedTokens }: LaunchSnapshot,
  { publicClient, adapter }: LaunchReader<Input>
) {
  let tokens: LaunchSnapshot['expectedTokens'];
  try {
    const context = { caller, chainId, to, publicClient };
    tokens = launchTokens.parse(await adapter.parseLaunchReceipt(receipt, context));
  } catch (cause) {
    if (isReadUnavailable(cause))
      throw unavailable(receipt, 'A network read failed while the adapter read the event.', cause);
    throw unconfirmed(receipt, 'The launch event is missing or does not match.', cause);
  }
  if (tokens.join() !== expectedTokens.join())
    throw unconfirmed(receipt, 'The launched tokens differ from the predictions.');
  return tokens;
}
