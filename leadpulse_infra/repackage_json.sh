# Clean rebuild deps for the 3 new/changed FUB functions
for fn in fub_oauth_init fub_oauth_callback fub_api_key_store; do
  echo "── $fn ──"
  ( cd lambda_src/$fn && rm -rf node_modules package-lock.json && npm install --production )
done

# Clear stale build zips so Terraform re-archives cleanly
rm -rf .build
