# Decommission Service

Removes a service from the IDP end to end:

1. Archives (reversible) or deletes (permanent) its GitHub repo, and strips the `idp` / `idp-*` topics so catalog discovery stops picking it up.
2. Unregisters the entity from the Backstage catalog, including the catalog location created when the service was scaffolded. Without that, an archived repo's `catalog-info.yaml` would bring the entity back on the next refresh.
3. Opens a PR in the platform repo that deletes `services/<name>/`. **Merge it.** Until you do, the `idp-services` ApplicationSet keeps deploying the service, and ArgoCD shows an app that Backstage no longer knows about. Merging prunes the Application and its workloads.

Only members of `platform-team` can run it.

## Which repo it touches

The repo comes from the service's `github.com/project-slug` annotation, which anyone who can edit its `catalog-info.yaml` can change. So before step 1 the template checks the slug against where the entity was registered from, and stops without changing anything if they disagree:

| Entity registered from | Slug is used when |
|---|---|
| A GitHub URL (scaffolded on AWS, or found by GitHub discovery) | it names that same repo |
| A test suite committed to the platform repo (`test-suites/<name>/catalog-info.yaml`) | always: only the platform repo writes these |
| Any other local file, anything else, or nowhere | never: the run stops |

Services scaffolded on Kind are registered without a slug, so for them step 1 is skipped.

A slug that names the platform repo itself is never archived or deleted. Services and test suites that live inside the platform repo carry its slug; for those, step 1 is skipped and steps 2 and 3 still run.

## How to use

1. Open Backstage → **Create**
2. Find **Decommission Service** and click **Choose**
3. Fill in the required parameters and click **Create**

## Source

Template definition: [`template.yaml`](../template.yaml)
