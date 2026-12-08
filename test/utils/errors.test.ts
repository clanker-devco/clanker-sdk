import { describe, expect, test } from 'bun:test';
import { ContractFunctionExecutionError, ContractFunctionRevertedError } from 'viem';
import { Clanker_PresaleEthToCreator_v4_1_abi } from '../../src/abi/v4.1/ClankerPresaleEthToCreator.js';
import { understandError, understandErrorCode } from '../../src/utils/errors.js';

const DEPRECATED_SELECTOR = '0xc73b9d7c';
const LABEL = 'This Clanker factory is closed to new launches. Use Clanker V5.';

const endPresaleRevert = (abi: typeof Clanker_PresaleEthToCreator_v4_1_abi | []) =>
  new ContractFunctionExecutionError(
    new ContractFunctionRevertedError({
      abi,
      data: DEPRECATED_SELECTOR,
      functionName: 'endPresale',
    }),
    {
      abi,
      args: [1n, '0x0000000000000000000000000000000000000000000000000000000000000000'],
      functionName: 'endPresale',
      contractAddress: '0x0000000000000000000000000000000000000001',
    }
  );

describe('Deprecated() from a closed factory', () => {
  test('decodes by name through the presale abi', () => {
    const error = understandError(endPresaleRevert(Clanker_PresaleEthToCreator_v4_1_abi));
    expect(error.data.rawName).toBe('Deprecated');
    expect(error.data.label).toBe(LABEL);
    expect(error.message).toBe(LABEL);
  });

  test('decodes by selector when the abi lacks the error', () => {
    const error = understandError(endPresaleRevert([]));
    expect(error.data.rawName).toBe('Deprecated');
    expect(error.data.label).toBe(LABEL);
  });

  test('decodes raw revert data', () => {
    expect(understandErrorCode(DEPRECATED_SELECTOR).data.label).toBe(LABEL);
  });
});
