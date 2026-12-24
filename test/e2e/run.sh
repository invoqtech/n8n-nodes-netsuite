#!/usr/bin/env bash
# End-to-end test: install the packed package in a real n8n, run a workflow
# against the mock NetSuite, check the output. Needs Node.js 24 and openssl.
#
#   N8N_VERSION=2.50.19 test/e2e/run.sh <work directory>
#
# The work directory keeps the n8n installation between runs (about 3 GB).
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
repo="$(cd "$here/../.." && pwd)"
work="${1:?give a work directory}"
version="${N8N_VERSION:-latest}"
port="${E2E_PORT:-18443}"
mkdir -p "$work"

echo "== n8n $version in $work"
if [ ! -x "$work/n8n/node_modules/.bin/n8n" ]; then
	mkdir -p "$work/n8n"
	(cd "$work/n8n" && npm init -y >/dev/null && npm install "n8n@$version" --no-audit --no-fund --loglevel=error)
fi
n8n="$work/n8n/node_modules/.bin/n8n"

echo "== pack and install the package as a community node"
# A new n8n home for each run: no state from an earlier run
run="$(mktemp -d "$work/run.XXXXXX")"
mkdir -p "$run/home/.n8n/nodes" "$run/pack"
(cd "$repo" && npm pack --silent --pack-destination "$run/pack" >/dev/null)
(cd "$run/home/.n8n/nodes" && npm init -y >/dev/null && npm install "$run"/pack/*.tgz --omit=peer --no-audit --no-fund --loglevel=error)

echo "== test certificate authority and server certificate"
openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj "/CN=e2e test authority" \
	-keyout "$run/ca.key" -out "$run/ca.pem" 2>/dev/null
openssl req -newkey rsa:2048 -nodes -subj "/CN=netsuite mock" -keyout "$run/server.key" -out "$run/server.csr" 2>/dev/null
printf 'subjectAltName=DNS:*.suitetalk.api.netsuite.com,DNS:*.restlets.api.netsuite.com\n' > "$run/san.cnf"
openssl x509 -req -in "$run/server.csr" -CA "$run/ca.pem" -CAkey "$run/ca.key" -CAcreateserial -days 2 \
	-extfile "$run/san.cnf" -out "$run/server.pem" 2>/dev/null

echo "== credential with a new private key (the mock checks the form of the assertion, not the signature)"
openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 -out "$run/client.key" 2>/dev/null
KEY_FILE="$run/client.key" OUT="$run/credentials.json" node -e '
	const fs = require("fs");
	fs.writeFileSync(process.env.OUT, JSON.stringify([{ id: "e2ecred", name: "NetSuite e2e", type: "netSuiteInvoqApi",
		data: { accountId: "1234567_SB1", consumerKey: " e2e-consumer-key ", certificateId: "e2e-cert", privateKey: fs.readFileSync(process.env.KEY_FILE, "utf8") } }]));'

: > "$run/requests.log"
node "$here/mock-netsuite.mjs" "$port" "$run/server.pem" "$run/server.key" "$run/requests.log" &
mock=$!
trap 'kill "$mock" 2>/dev/null || true' EXIT
sleep 1

# n8n gets a clean environment: only these variables. Any proxy or certificate
# setting of the machine (HTTPS_PROXY, GLOBAL_AGENT_*, npm_config_*) is gone,
# so all HTTPS goes to the mock and nothing can reach a real host.
n8n_env=(env -i PATH="$PATH" HOME="$run/home"
	N8N_USER_FOLDER="$run/home" N8N_ENCRYPTION_KEY="e2e-test-key"
	N8N_DIAGNOSTICS_ENABLED=false N8N_VERSION_NOTIFICATIONS_ENABLED=false N8N_RUNNERS_ENABLED=false
	NODE_EXTRA_CA_CERTS="$run/ca.pem"
	HTTPS_PROXY="http://127.0.0.1:$port" https_proxy="http://127.0.0.1:$port"
	HTTP_PROXY="http://127.0.0.1:$port" http_proxy="http://127.0.0.1:$port")

echo "== import and run"
"${n8n_env[@]}" "$n8n" import:credentials --input="$run/credentials.json" >/dev/null
"${n8n_env[@]}" "$n8n" import:workflow --input="$here/workflow.json" >/dev/null
"${n8n_env[@]}" "$n8n" execute --id e2e1 --rawOutput > "$run/execution.json" 2> "$run/n8n.err" || {
	echo "n8n execute failed"; tail -40 "$run/n8n.err"; head -c 3000 "$run/execution.json"; exit 1;
}

node "$here/check.mjs" "$run/execution.json" "$run/requests.log"
