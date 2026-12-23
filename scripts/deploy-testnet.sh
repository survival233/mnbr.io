#!/usr/bin/env bash
# Deploy HandoverEscrow to a test network.
#   bash scripts/deploy-testnet.sh base|avalanche            deploy
#   bash scripts/deploy-testnet.sh base|avalanche --dry-run  rehearse, sending nothing
set -euo pipefail
case "${1:-}" in
  base)      COIN=ETH;  RPC=https://sepolia.base.org; ID=84532; USDC=0x036CbD53842c5426634e7929541eC2318f3dCF7e ;;
  avalanche) COIN=AVAX; RPC=https://api.avax-test.network/ext/bc/C/rpc; ID=43113; USDC=0x5425890298aed601595a70AB815c96711a31Bc65 ;;
  *) echo "Usage: bash scripts/deploy-testnet.sh base|avalanche [--dry-run]"; exit 1 ;;
esac
RPC="${DEPLOY_RPC_URL:-$RPC}"
cd "$(dirname "$0")/../packages/settlement/contracts"
set -a
# shellcheck disable=SC1090
source "${DEPLOY_ENV_FILE:-.env.deploy}"
# shellcheck disable=SC1091
[[ -f .env ]] && source .env
set +a
export USDC_ADDRESS=$USDC # always this network's own USDC, whatever .env.deploy says

[[ "$(cast chain-id --rpc-url "$RPC")" == "$ID" ]] || { echo "$RPC is not chain $ID"; exit 1; }

if [[ "${2:-}" == "--dry-run" ]]; then
  exec forge script script/Deploy.s.sol --rpc-url "$RPC"
fi

DEPLOYER="$(cast wallet address --private-key "$PRIVATE_KEY")"
empty() { [[ "$(cast balance "$1" --rpc-url "$RPC")" == "0" ]]; }
if empty "$DEPLOYER"; then
  echo "The deployer $DEPLOYER has no test $COIN on $1. Fund it, then run this again."
  exit 1
fi
for WALLET in "$OPERATOR" "$ATTESTOR"; do
  empty "$WALLET" && echo "Note: $WALLET needs test $COIN before orders can run."
done

VERIFY=()
[[ -n "${ETHERSCAN_API_KEY:-}" && -z "${DEPLOY_RPC_URL:-}" ]] &&
  VERIFY=(--verify --verifier-url "https://api.etherscan.io/v2/api?chainid=$ID")
forge script script/Deploy.s.sol --rpc-url "$RPC" --broadcast ${VERIFY[@]+"${VERIFY[@]}"}

ESCROW="$(jq -r '.transactions[] | select(.transactionType == "CREATE") | .contractAddress' "broadcast/Deploy.s.sol/$ID/run-latest.json" | tail -1)"
cat <<DONE

Settings for apps/api/.env and Render:
SETTLEMENT_CHAIN=$1
CHAIN_ENV=testnet
RPC_URL=$RPC
USDC_ADDRESS=$USDC
HANDOVER_ESCROW_ADDRESS=$ESCROW
DONE
