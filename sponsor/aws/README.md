# Public testnet lookup sponsor

The HTTP API accepts public Visa key IDs and returns registry links. AWS Secrets Manager generates the dedicated testnet signer during stack creation. Lambda uses it to pay for eligible observations on GenLayer Testnet. The journal and spending counters live in DynamoDB. A five-minute recovery invocation can rebroadcast the exact journaled transaction if a submission was interrupted. API Gateway also accepts locally signed Base faucet claims at `POST /v1/claims` and verifies job-specific TAP signatures with the read-only `GET /v1/trials/{proof}` route.

## Deploy or update

From the repository root, select the intended AWS CLI profile and region, install dependencies with `npm ci --ignore-scripts`, and run the following in a POSIX shell. Reuse the same stack names for updates to preserve the endpoint, wallet and ledger.

```sh
export AWS_REGION=us-east-1
build_dir=$(mktemp -d)
aws cloudformation deploy --stack-name agent-registry-sponsor-artifacts \
  --template-file sponsor/aws/artifacts.yml
bucket=$(aws cloudformation describe-stacks --stack-name agent-registry-sponsor-artifacts \
  --query 'Stacks[0].Outputs[?OutputKey==`Bucket`].OutputValue | [0]' --output text)
sh sponsor/aws/package.sh "$build_dir"
digest=$(openssl dgst -sha256 -r "$build_dir/sponsor.zip" | cut -d' ' -f1)
aws s3 cp "$build_dir/sponsor.zip" "s3://$bucket/builds/$digest.zip"
aws cloudformation deploy --stack-name agent-registry-sponsor-testnet \
  --template-file sponsor/aws/stack.yml --capabilities CAPABILITY_IAM \
  --parameter-overrides "CodeBucket=$bucket" "CodeKey=builds/$digest.zip"
aws lambda invoke --function-name agent-registry-sponsor-testnet \
  --cli-binary-format raw-in-base64-out --payload '{"operation":"address"}' "$build_dir/address.json"
cat "$build_dir/address.json"
aws cloudformation describe-stacks --stack-name agent-registry-sponsor-testnet \
  --query 'Stacks[0].Outputs[?OutputKey==`Endpoint`].OutputValue | [0]' --output text
```

Fund the returned address with native GenLayer **testnet** GEN for lookups and Base Sepolia ETH for claims. Use the HTTPS endpoint as `sponsorUrl` in the public deployment manifest. A GET for a known key checks both registries without requesting a new observation. Inspect Lambda’s CloudWatch log group for upstream errors. Up to six concurrent requests can check the registries. Before releasing any signed transaction for broadcast, DynamoDB atomically records its nonce, key and budget reservation. The service caps new transactions at ten per UTC day and 0.02 test GEN per transaction. Base uses its own nonce journal and daily limit of ten claims. The relay simulates a zero-value call to a configured faucet and budgets up to 0.00005 test ETH per transaction using the execution fee ceiling and twice the estimated L1 data fee. The actual L1 fee depends on inclusion. AWS meters the API and infrastructure separately.

For rollback, redeploy the stack with a previous artifact key from the private bucket. The stack retains the signer and ledger on deletion or replacement. Keep those resources together when restoring service.

Run `node sponsor/aws/test-ledger.mjs` with a test AWS profile to exercise concurrent nonces and the spending cap against DynamoDB. It creates and removes a uniquely named test table. It broadcasts no transactions.
