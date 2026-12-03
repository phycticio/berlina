#!/bin/sh
# Stops the gate from starting without a long shared secret (see firefly.conf.template).
if [ "${#MONEY_GATE_SECRET}" -lt 32 ]; then
  echo "money_gate: MONEY_GATE_SECRET is missing or short in gate.env; run scripts/money-up.sh" >&2
  exit 1
fi
