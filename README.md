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
2. From the repository root, run `python3 scripts/release.py tasks`. You can give
   several plugin directories. The script runs `nodi plugin pack`, updates only
   those plugins in `index.json` and prints each tag and ZIP file. Use `--nodi PATH`
   to select a different executable or `--output DIR` to write the ZIP files
   outside `bin/`.
3. Create a GitHub Release in `nodihq/plugins` for each printed tag and attach
   the matching ZIP file. For example, Tasks 1.0.2 uses `tasks-v1.0.2` and
   `bin/tasks-1.0.2.zip`. The script only creates local files.
4. Once all the releases are published, commit `index.json` and push it to
   `main` so Nodi can find the packages.

## License

The plugins are under the [MIT License](LICENSE). Third-party code keeps its own license, see the `licenses` directory of each plugin.
