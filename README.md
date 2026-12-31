# Nodi plugins

The official plugins for Nodi. Each plugin has its own directory, manifest, version and README.

Install them in **Nodi Control Panel** under **Plugins**, or by ID.

```sh
nodi plugin install nodihq.tasks
```

To build one yourself, follow the build instructions in the plugin's README, then pack and install it
locally.

```sh
nodi plugin pack tasks -o tasks.zip
nodi plugin install tasks.zip
```

You can also install it in **Nodi Control Panel** under **Plugins** → **Install plugin**.

## Release a plugin

1. Set the version in `manifest.json` and build the plugin as described in its README.
   The ID must be `nodihq.` followed by the directory name. Native plugins need the
   programs for every system listed in the manifest. The build writes them to
   `native/`, which Git ignores.
   Put optional screenshots in the plugin's `.screenshots/` directory. Nodi shows
   PNG, JPG and WebP files in filename order. The ZIP excludes this directory.
2. From the repository root, run `python3 scripts/release.py tasks`. You can give
   several plugin directories. The script runs `nodi plugin pack`, updates only
   those plugins in `index.json` and prints each tag and ZIP file. Use `--nodi PATH`
   to select a different executable or `--output DIR` to write the ZIP files
   outside `bin/`. The script only creates local files.
3. Commit the plugin files, including its icon, README and screenshots. Nodi
   reads these from the release tag. Create a GitHub Release in `nodihq/plugins`
   at that commit for each printed tag and attach the matching ZIP file.
   Tags use `<id>-v<version>` and files use `<id>-<version>.zip`. For example,
   Tasks 1.0.2 uses `nodihq.tasks-v1.0.2` and `bin/nodihq.tasks-1.0.2.zip`.
4. Once all the releases are published, commit `index.json` and push it to
   `main` so Nodi can find the packages.

### Republish existing packages under their full IDs

Run `python3 scripts/release.py --refresh-index` to fill in the catalog details
for existing entries without rebuilding any packages. If a manifest ID or
version differs from the index, the script stops before writing any changes.
Each output line lists the old ZIP filename, the new tag and the new ZIP filename.

Download each original ZIP from its release and check its size and SHA-256
against `index.json`. Rename the file and attach it unchanged to the new release
at the original commit. Keep the old releases for Nodi 0.1.2. Publish the updated
index after all the new releases are available.

## Community plugins

Every 30 minutes, GitHub Actions runs `python3 -m scripts.community` to find
public repositories with the `nodi-plugin` topic. It updates [community.json](community.json)
only when the catalog changes. Community plugins are unreviewed.

Put `manifest.json` in the repository root or a first-level directory. Start
the plugin ID with your GitHub account name in lowercase and a dot. For each
plugin, the catalog uses the highest published version with a release tag
`<id>-v<version>` and a matching `<id>-<version>.zip` asset. It skips drafts
and prereleases. Commit the manifest, icon, README and screenshots before
tagging the release. The catalog reads them at that tag.

## License

The plugins are under the [MIT License](LICENSE). Third-party code keeps its own license, see the `licenses` directory of each plugin.
