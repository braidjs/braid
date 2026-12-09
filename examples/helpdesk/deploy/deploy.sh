#!/usr/bin/env bash
# Deploys Helpdesk to Google Cloud Run: one image, two services, because the example needs two
# origins — the app, and the sandbox origin MCP App views are framed from.
#
#   examples/helpdesk/deploy/deploy.sh                # uses $PROJECT, default braid-demos-helpdesk
#   PROJECT=my-project REGION=us-east1 examples/helpdesk/deploy/deploy.sh
#
# Needs gcloud signed in, and a project with billing linked (Cloud Run's free tier covers a demo;
# both services scale to zero). The first run enables the APIs it needs. Run from a Braid checkout:
# @braidlabs/sdui is bundled from source.
set -euo pipefail

PROJECT="${PROJECT:-braid-demos-helpdesk}"
REGION="${REGION:-us-central1}"
here="$(cd "$(dirname "$0")" && pwd)"
repo="$(cd "$here/../../.." && pwd)"
stage="$(mktemp -d)"
trap 'rm -rf "$stage"' EXIT

gcloud services enable run.googleapis.com cloudbuild.googleapis.com artifactregistry.googleapis.com \
  --project "$PROJECT" --quiet

number="$(gcloud projects describe "$PROJECT" --format='value(projectNumber)')"
# Cloud Run's deterministic URLs, known before the first deploy
host="https://helpdesk-${number}.${REGION}.run.app"
sandbox="https://helpdesk-sandbox-${number}.${REGION}.run.app"

(cd "$repo/examples/helpdesk" && node -e "
  import('./build.mjs').then((m) => m.build({ out: process.argv[1], tsconfig: process.argv[2] }))
" "$stage/dist" "$repo/tsconfig.base.json")
cp "$here/serve.mjs" "$here/Dockerfile" "$stage/"

image="${REGION}-docker.pkg.dev/${PROJECT}/cloud-run-source-deploy/helpdesk:$(date +%Y%m%d%H%M%S)"
gcloud artifacts repositories describe cloud-run-source-deploy --location "$REGION" --project "$PROJECT" >/dev/null 2>&1 ||
  gcloud artifacts repositories create cloud-run-source-deploy --repository-format docker \
    --location "$REGION" --project "$PROJECT" --quiet
gcloud builds submit "$stage" --tag "$image" --project "$PROJECT" --quiet

# Sessions live in one process, so one instance at most; zero when nobody is visiting.
for service in helpdesk helpdesk-sandbox; do
  gcloud run deploy "$service" --image "$image" --region "$REGION" --project "$PROJECT" \
    --allow-unauthenticated --min-instances 0 --max-instances 1 --concurrency 80 \
    --cpu 1 --memory 512Mi --timeout 3600 \
    --set-env-vars "HOST_ORIGIN=${host},SANDBOX_ORIGIN=${sandbox}" --quiet
done

echo "Helpdesk: ${host}/"
echo "Sandbox:  ${sandbox}"
