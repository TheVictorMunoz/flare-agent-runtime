/**
 * MasterAccountController ABI.
 *
 * Extracted from the deployed, verified diamond facets on Coston2 on 2026-08-10
 * (PersonalAccountsFacet, ReaderFacet, MemoInstructionsFacet, InstructionsFacet,
 * XrplProviderWalletsFacet). Only the functions this runtime calls are included.
 *
 * The contract address is resolved at runtime through FlareContractRegistry under
 * the registry name MasterAccountController; it is never hardcoded here.
 */

export const MASTER_ACCOUNT_CONTROLLER_ABI = [
  {
    inputs: [
      {
        internalType: 'string',
        name: '_xrplOwner',
        type: 'string',
      },
    ],
    name: 'getPersonalAccount',
    outputs: [
      {
        internalType: 'address',
        name: '_personalAccount',
        type: 'address',
      },
    ],
    stateMutability: 'view',
    type: 'function',
  },
  {
    inputs: [],
    name: 'agentVaults',
    outputs: [
      {
        components: [
          {
            internalType: 'uint256',
            name: 'agentVaultId',
            type: 'uint256',
          },
          {
            internalType: 'address',
            name: 'agentVaultAddress',
            type: 'address',
          },
        ],
        internalType: 'struct IReaderFacet.AgentVaultDetails[]',
        name: '_agentVaults',
        type: 'tuple[]',
      },
    ],
    stateMutability: 'view',
    type: 'function',
  },
  {
    inputs: [
      {
        internalType: 'string',
        name: '_xrplOwner',
        type: 'string',
      },
    ],
    name: 'getBalances',
    outputs: [
      {
        components: [
          {
            internalType: 'uint256',
            name: 'natBalance',
            type: 'uint256',
          },
          {
            components: [
              {
                internalType: 'address',
                name: 'token',
                type: 'address',
              },
              {
                internalType: 'uint256',
                name: 'balance',
                type: 'uint256',
              },
            ],
            internalType: 'struct IReaderFacet.TokenBalance',
            name: 'wNat',
            type: 'tuple',
          },
          {
            components: [
              {
                internalType: 'address',
                name: 'token',
                type: 'address',
              },
              {
                internalType: 'uint256',
                name: 'balance',
                type: 'uint256',
              },
            ],
            internalType: 'struct IReaderFacet.TokenBalance',
            name: 'fXrp',
            type: 'tuple',
          },
          {
            components: [
              {
                internalType: 'uint256',
                name: 'vaultId',
                type: 'uint256',
              },
              {
                internalType: 'address',
                name: 'vaultAddress',
                type: 'address',
              },
              {
                internalType: 'enum IVaultsFacet.VaultType',
                name: 'vaultType',
                type: 'uint8',
              },
              {
                internalType: 'uint256',
                name: 'shares',
                type: 'uint256',
              },
              {
                internalType: 'uint256',
                name: 'assets',
                type: 'uint256',
              },
            ],
            internalType: 'struct IReaderFacet.VaultBalance[]',
            name: 'vaults',
            type: 'tuple[]',
          },
        ],
        internalType: 'struct IReaderFacet.AccountBalances',
        name: '_balances',
        type: 'tuple',
      },
    ],
    stateMutability: 'view',
    type: 'function',
  },
  {
    inputs: [
      {
        internalType: 'address',
        name: '_account',
        type: 'address',
      },
    ],
    name: 'getBalances',
    outputs: [
      {
        components: [
          {
            internalType: 'uint256',
            name: 'natBalance',
            type: 'uint256',
          },
          {
            components: [
              {
                internalType: 'address',
                name: 'token',
                type: 'address',
              },
              {
                internalType: 'uint256',
                name: 'balance',
                type: 'uint256',
              },
            ],
            internalType: 'struct IReaderFacet.TokenBalance',
            name: 'wNat',
            type: 'tuple',
          },
          {
            components: [
              {
                internalType: 'address',
                name: 'token',
                type: 'address',
              },
              {
                internalType: 'uint256',
                name: 'balance',
                type: 'uint256',
              },
            ],
            internalType: 'struct IReaderFacet.TokenBalance',
            name: 'fXrp',
            type: 'tuple',
          },
          {
            components: [
              {
                internalType: 'uint256',
                name: 'vaultId',
                type: 'uint256',
              },
              {
                internalType: 'address',
                name: 'vaultAddress',
                type: 'address',
              },
              {
                internalType: 'enum IVaultsFacet.VaultType',
                name: 'vaultType',
                type: 'uint8',
              },
              {
                internalType: 'uint256',
                name: 'shares',
                type: 'uint256',
              },
              {
                internalType: 'uint256',
                name: 'assets',
                type: 'uint256',
              },
            ],
            internalType: 'struct IReaderFacet.VaultBalance[]',
            name: 'vaults',
            type: 'tuple[]',
          },
        ],
        internalType: 'struct IReaderFacet.AccountBalances',
        name: '_balances',
        type: 'tuple',
      },
    ],
    stateMutability: 'view',
    type: 'function',
  },
  {
    inputs: [
      {
        internalType: 'address',
        name: '_address',
        type: 'address',
      },
    ],
    name: 'isSmartAccount',
    outputs: [
      {
        internalType: 'bool',
        name: '_isSmartAccount',
        type: 'bool',
      },
      {
        internalType: 'string',
        name: '_xrplOwner',
        type: 'string',
      },
    ],
    stateMutability: 'view',
    type: 'function',
  },
  {
    inputs: [],
    name: 'vaults',
    outputs: [
      {
        components: [
          {
            internalType: 'uint256',
            name: 'vaultId',
            type: 'uint256',
          },
          {
            internalType: 'address',
            name: 'vaultAddress',
            type: 'address',
          },
          {
            internalType: 'enum IVaultsFacet.VaultType',
            name: 'vaultType',
            type: 'uint8',
          },
        ],
        internalType: 'struct IReaderFacet.VaultDetails[]',
        name: '_vaults',
        type: 'tuple[]',
      },
    ],
    stateMutability: 'view',
    type: 'function',
  },
  {
    inputs: [
      {
        internalType: 'address',
        name: '_personalAccount',
        type: 'address',
      },
    ],
    name: 'getExecutor',
    outputs: [
      {
        internalType: 'address',
        name: '',
        type: 'address',
      },
    ],
    stateMutability: 'view',
    type: 'function',
  },
  {
    inputs: [
      {
        internalType: 'address',
        name: '_personalAccount',
        type: 'address',
      },
    ],
    name: 'getNonce',
    outputs: [
      {
        internalType: 'uint256',
        name: '',
        type: 'uint256',
      },
    ],
    stateMutability: 'view',
    type: 'function',
  },
  {
    inputs: [
      {
        internalType: 'bytes32',
        name: '_transactionId',
        type: 'bytes32',
      },
    ],
    name: 'isTransactionIdUsed',
    outputs: [
      {
        internalType: 'bool',
        name: '',
        type: 'bool',
      },
    ],
    stateMutability: 'view',
    type: 'function',
  },
  {
    inputs: [
      {
        components: [
          {
            internalType: 'bytes32[]',
            name: 'merkleProof',
            type: 'bytes32[]',
          },
          {
            components: [
              {
                internalType: 'bytes32',
                name: 'attestationType',
                type: 'bytes32',
              },
              {
                internalType: 'bytes32',
                name: 'sourceId',
                type: 'bytes32',
              },
              {
                internalType: 'uint64',
                name: 'votingRound',
                type: 'uint64',
              },
              {
                internalType: 'uint64',
                name: 'lowestUsedTimestamp',
                type: 'uint64',
              },
              {
                components: [
                  {
                    internalType: 'bytes32',
                    name: 'transactionId',
                    type: 'bytes32',
                  },
                  {
                    internalType: 'uint256',
                    name: 'inUtxo',
                    type: 'uint256',
                  },
                  {
                    internalType: 'uint256',
                    name: 'utxo',
                    type: 'uint256',
                  },
                ],
                internalType: 'struct IPayment.RequestBody',
                name: 'requestBody',
                type: 'tuple',
              },
              {
                components: [
                  {
                    internalType: 'uint64',
                    name: 'blockNumber',
                    type: 'uint64',
                  },
                  {
                    internalType: 'uint64',
                    name: 'blockTimestamp',
                    type: 'uint64',
                  },
                  {
                    internalType: 'bytes32',
                    name: 'sourceAddressHash',
                    type: 'bytes32',
                  },
                  {
                    internalType: 'bytes32',
                    name: 'sourceAddressesRoot',
                    type: 'bytes32',
                  },
                  {
                    internalType: 'bytes32',
                    name: 'receivingAddressHash',
                    type: 'bytes32',
                  },
                  {
                    internalType: 'bytes32',
                    name: 'intendedReceivingAddressHash',
                    type: 'bytes32',
                  },
                  {
                    internalType: 'int256',
                    name: 'spentAmount',
                    type: 'int256',
                  },
                  {
                    internalType: 'int256',
                    name: 'intendedSpentAmount',
                    type: 'int256',
                  },
                  {
                    internalType: 'int256',
                    name: 'receivedAmount',
                    type: 'int256',
                  },
                  {
                    internalType: 'int256',
                    name: 'intendedReceivedAmount',
                    type: 'int256',
                  },
                  {
                    internalType: 'bytes32',
                    name: 'standardPaymentReference',
                    type: 'bytes32',
                  },
                  {
                    internalType: 'bool',
                    name: 'oneToOne',
                    type: 'bool',
                  },
                  {
                    internalType: 'uint8',
                    name: 'status',
                    type: 'uint8',
                  },
                ],
                internalType: 'struct IPayment.ResponseBody',
                name: 'responseBody',
                type: 'tuple',
              },
            ],
            internalType: 'struct IPayment.Response',
            name: 'data',
            type: 'tuple',
          },
        ],
        internalType: 'struct IPayment.Proof',
        name: '_proof',
        type: 'tuple',
      },
      {
        internalType: 'string',
        name: '_xrplAddress',
        type: 'string',
      },
    ],
    name: 'executeInstruction',
    outputs: [],
    stateMutability: 'payable',
    type: 'function',
  },
  {
    inputs: [
      {
        internalType: 'uint256',
        name: '_collateralReservationId',
        type: 'uint256',
      },
    ],
    name: 'getTransactionIdForCollateralReservation',
    outputs: [
      {
        internalType: 'bytes32',
        name: '',
        type: 'bytes32',
      },
    ],
    stateMutability: 'view',
    type: 'function',
  },
  {
    inputs: [
      {
        internalType: 'string',
        name: '_xrplAddress',
        type: 'string',
      },
      {
        internalType: 'bytes32',
        name: '_paymentReference',
        type: 'bytes32',
      },
      {
        internalType: 'bytes32',
        name: '_transactionId',
        type: 'bytes32',
      },
    ],
    name: 'reserveCollateral',
    outputs: [
      {
        internalType: 'uint256',
        name: '_collateralReservationId',
        type: 'uint256',
      },
    ],
    stateMutability: 'payable',
    type: 'function',
  },
  {
    inputs: [],
    name: 'getXrplProviderWallets',
    outputs: [
      {
        internalType: 'string[]',
        name: '',
        type: 'string[]',
      },
    ],
    stateMutability: 'view',
    type: 'function',
  },
] as const;
