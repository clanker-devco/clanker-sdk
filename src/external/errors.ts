import { ClankerError } from '../utils/errors.js';
import type { ConfirmationError, LaunchError, SubmissionError } from './types.js';

type LaunchErrorName = SubmissionError | ConfirmationError;
type LaunchErrorType = ClankerError['data']['type'];

export const CHECK_WALLET = 'Check wallet activity before you launch again.';

/** `unknown` means that the SDK cannot prove the cause or the result. */
const ERROR_TYPES: Record<LaunchErrorName, LaunchErrorType> = {
  InvalidInput: 'caller',
  InvalidCall: 'caller',
  TargetNotAllowed: 'caller',
  UserRejected: 'caller',
  ChainMismatch: 'state',
  AccountMismatch: 'state',
  InvalidPreparation: 'state',
  WalletRequired: 'state',
  SimulationFailed: 'state',
  AlreadyLaunched: 'state',
  LaunchFailed: 'state',
  NetworkError: 'unknown',
  SendUncertain: 'unknown',
  ReceiptUnavailable: 'unknown',
  LaunchUnconfirmed: 'unknown',
};

// Error names, not classes: an adapter can bundle its own copy of viem.
const EXECUTION_ERRORS = [
  'ExecutionRevertedError',
  'ContractFunctionRevertedError',
  'InsufficientFundsError',
  // Base nodes use this code when the call itself fails, for example when it runs out of gas.
  'TransactionRejectedRpcError',
];
const NETWORK_ERRORS = [
  'HttpRequestError',
  'TimeoutError',
  'WebSocketRequestError',
  'SocketClosedError',
  'LimitExceededRpcError',
  'InternalRpcError',
  'ResourceUnavailableRpcError',
  'ProviderDisconnectedError',
  'ChainDisconnectedError',
  'UnknownRpcError',
  // A node that does not have the block yet, and a rate limit with its own code.
  'InvalidInputRpcError',
  'ResourceNotFoundRpcError',
  'RpcRequestError',
];
const NOT_FOUND_ERRORS = [
  'WaitForTransactionReceiptTimeoutError',
  'TransactionNotFoundError',
  'TransactionReceiptNotFoundError',
  'BlockNotFoundError',
];

const USER_REJECTED = 4001;
const METHOD_NOT_SUPPORTED = [-32601, -32004];

/** Lists an error and its causes. The limit stops a cause that points to itself. */
function errorChain(error: unknown) {
  const chain: { name?: string; code?: unknown; raw?: unknown; cause?: unknown }[] = [];
  let current = error as (typeof chain)[number] | undefined;
  while (current && chain.length < 16) {
    chain.push(current);
    current = current.cause as typeof current;
  }
  return chain;
}

const hasName = (error: unknown, names: string[]) =>
  errorChain(error).some(({ name }) => name !== undefined && names.includes(name));

// viem wraps a provider code in another code, so every code in the chain must match.
const hasOnlyCodes = (error: unknown, allowed: number[]) => {
  const codes = errorChain(error).flatMap(({ code }) => (typeof code === 'number' ? [code] : []));
  return codes.length > 0 && codes.every((code) => allowed.includes(code));
};

/** viem reports an internal node error of `readContract` as a revert, but without revert data. */
const isNodeFailure = (error: unknown) =>
  errorChain(error).some(
    ({ name, raw, cause }) =>
      name === 'ContractFunctionRevertedError' && !raw && hasName(cause, ['InternalRpcError'])
  );

/** viem can wrap a revert in an RPC error, so a network name alone is not enough. */
const isRevert = (error: unknown) => hasName(error, EXECUTION_ERRORS) && !isNodeFailure(error);

export const isNetworkError = (error: unknown) =>
  hasName(error, NETWORK_ERRORS) && !isRevert(error);

export const isReadUnavailable = (error: unknown) =>
  isNetworkError(error) || hasName(error, NOT_FOUND_ERRORS);

export const isMethodUnsupported = (error: unknown) => hasOnlyCodes(error, METHOD_NOT_SUPPORTED);

/** viem throws this error before it makes a request. */
export const isAccountUnsupported = (error: unknown) =>
  hasName(error, ['AccountTypeNotSupportedError']);

/** Text for a label. The full message of a viem error can hold the RPC URL with its key. */
export const errorText = (error: unknown) =>
  error instanceof Error
    ? (error as { shortMessage?: string }).shortMessage || error.message
    : undefined;

export function launchError<Name extends LaunchErrorName>(
  rawName: Name,
  label: string,
  { cause, type = ERROR_TYPES[rawName] }: { cause?: unknown; type?: LaunchErrorType } = {}
) {
  const error = new ClankerError(cause instanceof Error ? cause : new Error(label, { cause }), {
    rawName,
    label,
    type,
  });
  // A site can read the revert data of the contract through the standard `cause` chain.
  if (cause !== undefined) error.cause = cause;
  return error as LaunchError<Name>;
}

/** Keeps an SDK error. Any other error becomes `rawName`. */
export function toLaunchError<Name extends LaunchErrorName>(
  error: unknown,
  rawName: Name,
  label = 'Something went wrong. Try again.'
) {
  if (error instanceof ClankerError) return error as LaunchError<Name>;
  return launchError(rawName, label, { cause: error, type: 'unknown' });
}

export const networkError = (cause: unknown, label = 'A network read failed. Try again.') =>
  launchError('NetworkError', label, { cause });

export function simulationError(error: unknown) {
  if (error instanceof ClankerError) return error;
  if (isNetworkError(error))
    return networkError(error, 'A network read failed during the simulation. Try again.');
  const label = `The launch call fails in simulation. ${errorText(error) ?? ''}`.trim();
  return launchError('SimulationFailed', label, { cause: error });
}

/**
 * After a send starts, only a plain 4001 is a rejection. It is not a full proof: a wallet popup can
 * also report it when the user approves and then closes the popup.
 */
export function sendError(cause: unknown) {
  if (hasOnlyCodes(cause, [USER_REJECTED]))
    return launchError('UserRejected', `The wallet reported a rejection. ${CHECK_WALLET}`, {
      cause,
    });
  return launchError('SendUncertain', `The wallet did not confirm the send. ${CHECK_WALLET}`, {
    cause,
  });
}
