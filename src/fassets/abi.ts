/**
 * FAssets AssetManager ABI (FXRP).
 *
 * Extracted from the deployed, verified AssetManagerFXRP diamond facets on
 * Coston2 on 2026-08-10: CollateralReservationsFacet, MintingFacet,
 * RedemptionRequestsFacet, DirectMintingFacet, AvailableAgentsFacet and
 * SystemInfoFacet. Only the functions this runtime calls are included.
 *
 * The AssetManager address is resolved at runtime through FlareContractRegistry
 * under the registry name AssetManagerFXRP; it is never hardcoded here.
 */

export const ASSET_MANAGER_ABI = [
  {
    inputs: [
      {
        internalType: 'uint256',
        name: '_lots',
        type: 'uint256',
      },
    ],
    name: 'collateralReservationFee',
    outputs: [
      {
        internalType: 'uint256',
        name: '_reservationFeeNATWei',
        type: 'uint256',
      },
    ],
    stateMutability: 'view',
    type: 'function',
  },
  {
    inputs: [
      {
        internalType: 'address',
        name: '_agentVault',
        type: 'address',
      },
      {
        internalType: 'uint256',
        name: '_lots',
        type: 'uint256',
      },
      {
        internalType: 'uint256',
        name: '_maxMintingFeeBIPS',
        type: 'uint256',
      },
      {
        internalType: 'address payable',
        name: '_executor',
        type: 'address',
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
        name: '_payment',
        type: 'tuple',
      },
      {
        internalType: 'uint256',
        name: '_crtId',
        type: 'uint256',
      },
    ],
    name: 'executeMinting',
    outputs: [],
    stateMutability: 'nonpayable',
    type: 'function',
  },
  {
    inputs: [
      {
        internalType: 'address',
        name: '_agentVault',
        type: 'address',
      },
    ],
    name: 'maxRedemptionFromAgent',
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
        internalType: 'uint256',
        name: '_lots',
        type: 'uint256',
      },
      {
        internalType: 'string',
        name: '_redeemerUnderlyingAddressString',
        type: 'string',
      },
      {
        internalType: 'address payable',
        name: '_executor',
        type: 'address',
      },
    ],
    name: 'redeem',
    outputs: [
      {
        internalType: 'uint256',
        name: '_redeemedAmountUBA',
        type: 'uint256',
      },
    ],
    stateMutability: 'payable',
    type: 'function',
  },
  {
    inputs: [
      {
        internalType: 'uint256',
        name: '_amountUBA',
        type: 'uint256',
      },
      {
        internalType: 'string',
        name: '_redeemerUnderlyingAddressString',
        type: 'string',
      },
      {
        internalType: 'address payable',
        name: '_executor',
        type: 'address',
      },
    ],
    name: 'redeemAmount',
    outputs: [
      {
        internalType: 'uint256',
        name: '_redeemedAmountUBA',
        type: 'uint256',
      },
    ],
    stateMutability: 'payable',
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
    name: 'directMintingDelayState',
    outputs: [
      {
        internalType: 'enum IDirectMinting.DirectMintingDelayState',
        name: '_delayState',
        type: 'uint8',
      },
      {
        internalType: 'uint256',
        name: '_allowedAt',
        type: 'uint256',
      },
      {
        internalType: 'uint256',
        name: '_startedAt',
        type: 'uint256',
      },
    ],
    stateMutability: 'view',
    type: 'function',
  },
  {
    inputs: [],
    name: 'directMintingPaymentAddress',
    outputs: [
      {
        internalType: 'string',
        name: '',
        type: 'string',
      },
    ],
    stateMutability: 'view',
    type: 'function',
  },
  {
    inputs: [
      {
        internalType: 'uint256',
        name: '_start',
        type: 'uint256',
      },
      {
        internalType: 'uint256',
        name: '_end',
        type: 'uint256',
      },
    ],
    name: 'getAvailableAgentsDetailedList',
    outputs: [
      {
        components: [
          {
            internalType: 'address',
            name: 'agentVault',
            type: 'address',
          },
          {
            internalType: 'address',
            name: 'ownerManagementAddress',
            type: 'address',
          },
          {
            internalType: 'uint256',
            name: 'feeBIPS',
            type: 'uint256',
          },
          {
            internalType: 'uint256',
            name: 'mintingVaultCollateralRatioBIPS',
            type: 'uint256',
          },
          {
            internalType: 'uint256',
            name: 'mintingPoolCollateralRatioBIPS',
            type: 'uint256',
          },
          {
            internalType: 'uint256',
            name: 'freeCollateralLots',
            type: 'uint256',
          },
          {
            internalType: 'enum AgentInfo.Status',
            name: 'status',
            type: 'uint8',
          },
        ],
        internalType: 'struct AvailableAgentInfo.Data[]',
        name: '_agents',
        type: 'tuple[]',
      },
      {
        internalType: 'uint256',
        name: '_totalLength',
        type: 'uint256',
      },
    ],
    stateMutability: 'view',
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
    name: 'collateralReservationInfo',
    outputs: [
      {
        components: [
          {
            internalType: 'uint64',
            name: 'collateralReservationId',
            type: 'uint64',
          },
          {
            internalType: 'address',
            name: 'agentVault',
            type: 'address',
          },
          {
            internalType: 'address',
            name: 'minter',
            type: 'address',
          },
          {
            internalType: 'string',
            name: 'paymentAddress',
            type: 'string',
          },
          {
            internalType: 'bytes32',
            name: 'paymentReference',
            type: 'bytes32',
          },
          {
            internalType: 'uint256',
            name: 'valueUBA',
            type: 'uint256',
          },
          {
            internalType: 'uint128',
            name: 'mintingFeeUBA',
            type: 'uint128',
          },
          {
            internalType: 'uint128',
            name: 'reservationFeeNatWei',
            type: 'uint128',
          },
          {
            internalType: 'uint16',
            name: 'poolFeeShareBIPS',
            type: 'uint16',
          },
          {
            internalType: 'uint64',
            name: 'firstUnderlyingBlock',
            type: 'uint64',
          },
          {
            internalType: 'uint64',
            name: 'lastUnderlyingBlock',
            type: 'uint64',
          },
          {
            internalType: 'uint64',
            name: 'lastUnderlyingTimestamp',
            type: 'uint64',
          },
          {
            internalType: 'address',
            name: 'executor',
            type: 'address',
          },
          {
            internalType: 'uint256',
            name: 'executorFeeNatWei',
            type: 'uint256',
          },
          {
            internalType: 'enum CollateralReservationInfo.Status',
            name: 'status',
            type: 'uint8',
          },
        ],
        internalType: 'struct CollateralReservationInfo.Data',
        name: '',
        type: 'tuple',
      },
    ],
    stateMutability: 'view',
    type: 'function',
  },
  {
    inputs: [],
    name: 'mintingPaused',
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
        internalType: 'uint256',
        name: '_redemptionRequestId',
        type: 'uint256',
      },
    ],
    name: 'redemptionRequestInfo',
    outputs: [
      {
        components: [
          {
            internalType: 'uint64',
            name: 'redemptionRequestId',
            type: 'uint64',
          },
          {
            internalType: 'enum RedemptionRequestInfo.Status',
            name: 'status',
            type: 'uint8',
          },
          {
            internalType: 'address',
            name: 'agentVault',
            type: 'address',
          },
          {
            internalType: 'address',
            name: 'redeemer',
            type: 'address',
          },
          {
            internalType: 'string',
            name: 'paymentAddress',
            type: 'string',
          },
          {
            internalType: 'bytes32',
            name: 'paymentReference',
            type: 'bytes32',
          },
          {
            internalType: 'uint128',
            name: 'valueUBA',
            type: 'uint128',
          },
          {
            internalType: 'uint128',
            name: 'feeUBA',
            type: 'uint128',
          },
          {
            internalType: 'uint16',
            name: 'poolFeeShareBIPS',
            type: 'uint16',
          },
          {
            internalType: 'uint64',
            name: 'firstUnderlyingBlock',
            type: 'uint64',
          },
          {
            internalType: 'uint64',
            name: 'lastUnderlyingBlock',
            type: 'uint64',
          },
          {
            internalType: 'uint64',
            name: 'lastUnderlyingTimestamp',
            type: 'uint64',
          },
          {
            internalType: 'uint64',
            name: 'timestamp',
            type: 'uint64',
          },
          {
            internalType: 'bool',
            name: 'poolSelfClose',
            type: 'bool',
          },
          {
            internalType: 'bool',
            name: 'transferToCoreVault',
            type: 'bool',
          },
          {
            internalType: 'address',
            name: 'executor',
            type: 'address',
          },
          {
            internalType: 'uint256',
            name: 'executorFeeNatWei',
            type: 'uint256',
          },
        ],
        internalType: 'struct RedemptionRequestInfo.Data',
        name: '',
        type: 'tuple',
      },
    ],
    stateMutability: 'view',
    type: 'function',
  },
  {
    name: 'lotSize',
    inputs: [],
    outputs: [
      {
        type: 'uint256',
        name: '_lotSizeUBA',
      },
    ],
    stateMutability: 'view',
    type: 'function',
  },
  {
    name: 'assetMintingDecimals',
    inputs: [],
    outputs: [
      {
        type: 'uint8',
        name: '_decimals',
      },
    ],
    stateMutability: 'view',
    type: 'function',
  },
  {
    name: 'assetMintingGranularityUBA',
    inputs: [],
    outputs: [
      {
        type: 'uint256',
        name: '_granularity',
      },
    ],
    stateMutability: 'view',
    type: 'function',
  },
  {
    name: 'fAsset',
    inputs: [],
    outputs: [
      {
        type: 'address',
        name: '_fAsset',
      },
    ],
    stateMutability: 'view',
    type: 'function',
  },
] as const;
