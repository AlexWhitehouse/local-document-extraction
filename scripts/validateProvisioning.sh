#!/usr/bin/env bash
set -euo pipefail

cd -- "$(dirname -- "$0")/.."
ruby -ryaml -e '
  deployment = YAML.load_stream(File.read(ARGV.fetch(0)))
  migration = YAML.load_stream(File.read(ARGV.fetch(1)))
  aws = YAML.parse_file(ARGV.fetch(2))
  abort "Unexpected Kubernetes deployment resources" unless deployment.map { |doc| doc.fetch("kind") } == %w[Deployment Service PodDisruptionBudget]
  abort "Expected a migration Job" unless migration.length == 1 && migration.first.fetch("kind") == "Job"
  abort "Expected an AWS launch template" unless aws
' deploy/kubernetes/app.yaml deploy/kubernetes/migrate.yaml deploy/aws-launch-template.yaml

if command -v kubeconform >/dev/null 2>&1; then
  kubeconform -strict -kubernetes-version 1.33.0 -summary deploy/kubernetes/
fi
