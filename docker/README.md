# Docker

Choose a device to see its Docker containers and images. Search by name, image,
port or Compose project. Start, stop or restart a container from its menu.
Stop a container before removing it. Removal keeps its volumes.

Open **Logs** to follow the last 500 lines and new output. Pause scrolling to
read earlier lines, filter the log, or copy the visible results. **Download** saves the visible logs or command output. The window keeps
up to 1 MB of output. Returning to the list or hiding the window stops the log
stream. The list refreshes every five seconds while the window is visible.

Use **Run command** to run one line with `sh -c` inside a running container.
The output includes standard error and the exit code. **Stop** signals the
command through its input stream. In containers with `setsid`, it targets the
command’s process group. Without it, child processes may outlive the shell.

**Images** lists each image once with all of its tags. A stopped container
still counts as using an image. **Remove unused** shows all unused images on
the device, including those outside the search results. The total counts each
image once. Shared layers can make the space freed smaller.

## Requirements

Log in as an administrator in Nodi and enable system access on the selected
device. The user running Nodi there needs the Docker CLI and permission to
connect to the Docker daemon. Commands use the CLI’s current Docker context.

## Build

No build step or third-party dependencies are required. From the repository
root, run `nodi plugin pack docker`.
