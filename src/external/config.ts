import {
  type Address,
  type Client,
  concatHex,
  getAddress,
  type Hex,
  hexToString,
  isAddress,
  numberToHex,
  stringToHex,
  zeroAddress,
} from 'viem';
import { base, baseSepolia } from 'viem/chains';
import * as z from 'zod/v4';
import { launchError } from './errors.js';
import type { ExternalChainId, ExternalLaunchAdapter, LaunchSnapshot } from './types.js';

export const CHAINS = {
  8453: { chain: base, tokenPage: 'https://clanker.world/clanker/' },
  84532: { chain: baseSepolia, tokenPage: 'https://clanker.world/clanker/testnet/' },
} as const satisfies Record<ExternalChainId, object>;

/** Base builder code of Clanker. */
const CLANKER_CODE = 'bc_l9zlap1l';
/** Each ERC-8021 suffix ends with this marker, so it also finds the tag of another app. */
const ERC8021_MARKER = '80218021802180218021802180218021';
/** The code length and the schema ID, one byte each, and the marker. */
const TAG_END_LENGTH = 4 + ERC8021_MARKER.length;
/** The tag stores the length of the codes in one byte. */
const MAX_CODES_LENGTH = 255;

const joinCodes = (codes: readonly string[]) => [...new Set([CLANKER_CODE, ...codes])].join();

/** ERC-8021 suffix with the Clanker code and the codes of the partner. */
export const attributionTag = (codes: readonly string[] = []) => {
  const joined = joinCodes(codes);
  return concatHex([
    stringToHex(joined),
    numberToHex(joined.length, { size: 1 }),
    '0x00',
    `0x${ERC8021_MARKER}`,
  ]);
};

/** Reads the codes from the saved tag, because a site can change its codes after a launch. */
const hasClankerTag = ({ data, rawData }: { data: Hex; rawData: Hex }) => {
  const codes = hexToString(`0x${data.slice(rawData.length, -TAG_END_LENGTH)}`).split(',');
  return data.toLowerCase() === concatHex([rawData, attributionTag(codes)]).toLowerCase();
};

const hasMethods = (value: unknown, ...names: string[]) =>
  names.every((name) => typeof (value as Record<string, unknown> | null)?.[name] === 'function');

const chainId = z.literal([8453, 84532], { error: 'chainId must be 8453 or 84532.' });
const address = (error: string) =>
  z
    .custom<Address>(
      (value) =>
        typeof value === 'string' &&
        isAddress(value, { strict: false }) &&
        value.toLowerCase() !== zeroAddress,
      { error }
    )
    .transform((value) => getAddress(value));
const callData = (error: string) =>
  z.custom<Hex>((value) => typeof value === 'string' && /^0x(?:[\da-fA-F]{2})+$/.test(value), {
    error,
  });

const target = address('The launch contract is not a valid address.');
const value = z
  .bigint({ error: 'The launch value is not a valid amount.' })
  .nonnegative()
  .max(2n ** 256n - 1n);
const untaggedData = callData('The launch call data is not valid.').refine(
  (data) => !data.toLowerCase().endsWith(ERC8021_MARKER),
  { error: 'The launch call data already has an attribution tag.' }
);
export const launchTokens = z
  .array(address('A token address is not valid.'), { error: 'The token addresses are missing.' })
  .min(1, { error: 'The token addresses are missing.' })
  .refine((tokens) => new Set(tokens).size === tokens.length, {
    error: 'Two token addresses are the same.',
  })
  .readonly();

const launchCall = z.object(
  { to: target, data: untaggedData, value, expectedTokens: launchTokens },
  { error: 'The adapter returned no call.' }
);

const savedLaunch = z
  .object({
    chainId,
    caller: address('The caller is not a valid address.'),
    to: target,
    value,
    rawData: untaggedData,
    data: callData('The tagged call data is not valid.'),
    expectedTokens: launchTokens,
  })
  .refine(hasClankerTag, { error: 'The saved call data does not have the Clanker tag.' });

const clientConfig = z
  .object(
    {
      chainId,
      publicClient: z.custom<Client>((client) => hasMethods(client, 'request', 'extend'), {
        error: 'publicClient must be a viem client.',
      }),
      adapter: z.custom<ExternalLaunchAdapter<never>>(
        (adapter) => hasMethods(adapter, 'buildLaunch', 'parseLaunchReceipt'),
        { error: 'adapter must implement buildLaunch and parseLaunchReceipt.' }
      ),
      allowedTargets: z.array(address('allowedTargets must contain nonzero addresses.'), {
        error: 'allowedTargets must be a list.',
      }),
      wallet: z
        .custom<Client>((wallet) => hasMethods(wallet, 'request'), {
          error: 'wallet must be a viem client.',
        })
        .optional(),
      caller: address('caller must be a nonzero address.').optional(),
      builderCodes: z
        .array(z.string().regex(/^[\w-]+$/, { error: 'A builder code is not valid.' }), {
          error: 'builderCodes must be a list of codes.',
        })
        .refine((codes) => joinCodes(codes).length <= MAX_CODES_LENGTH, {
          error: 'builderCodes are too long.',
        })
        .optional(),
    },
    { error: 'config must be an object.' }
  )
  .refine(({ wallet, caller }) => (wallet === undefined) !== (caller === undefined), {
    error: 'Pass exactly one of wallet or caller.',
  });

const firstIssue = (error: unknown, fallback: string) =>
  (error instanceof z.ZodError && error.issues[0]?.message) || fallback;

export function parseConfig(config: unknown) {
  const { data, error } = clientConfig.safeParse(config);
  if (error) throw new TypeError(firstIssue(error, 'The config is not valid.'));
  return data;
}

export function parseLaunchCall(call: unknown) {
  try {
    return launchCall.parse(call);
  } catch (cause) {
    const label = firstIssue(cause, 'The adapter returned an unreadable call.');
    throw launchError('InvalidCall', label, { cause });
  }
}

export function parseSavedLaunch(launch: unknown): LaunchSnapshot {
  try {
    return savedLaunch.parse(launch);
  } catch (cause) {
    const label = `The saved launch request is invalid. ${firstIssue(cause, 'Restore the original.')}`;
    throw launchError('LaunchUnconfirmed', label, { cause });
  }
}
