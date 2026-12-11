# Run a service on an imp

Use `impz service` to run a process in the foreground and start it again at each boot. Point the
imp's URL at the process. Follow the process's logs without waking the imp. For services that come
with an image, see [how the guest starts them](../architecture/guests/boot.md#workload-container).

1. Add the service. In this example, run BusyBox on an imp named `box` to serve files from
   `/srv/www`. If the process needs another service, have it retry the connection while that service
   starts.

   ```sh
   impz service add box web --http-port 8080 -- busybox httpd -f -p 8080 -h /srv/www
   ```

   The agent saves the definition on the imp's disk and starts the service. To replace `web`, rerun
   the command with `--replace` before `--`. Include every setting you want to keep. The old process
   stops before the replacement starts.

2. Check the service, then open one of the URLs printed by `impz url`.

   ```sh
   impz service ls box
   impz url box
   ```

   Expect `web` to be running and the URL to serve files from `/srv/www`. If the port update failed,
   the service definition is still saved. Run the `impz set` command from the error with a token
   that has the [`manage` scope](./tokens.md#scopes). If the URL fails after you set the port, check
   the service's logs.

   On a sleeping imp, `impz service ls` shows the list from when the imp went to sleep. If there is
   no saved list, start the imp and run `impz service ls` again.

3. Read recent output to diagnose a failure. Name the service to read its log even after you remove
   it.

   ```sh
   impz logs box web -n 20
   ```

   You get the last 20 available lines from the current and rotated logs. This command wakes a
   sleeping imp or boots a stopped one.

4. Follow the log while you restart the service. Run the first command in one terminal and the
   second in another.

   ```sh
   impz logs box web -f
   impz service restart box web
   ```

   The agent reloads the service definition on restart. Keep `impz logs -f` running through log
   rotation and sleep. You may miss lines written during rotation. If the imp sleeps or stops,
   `impz logs -f` waits until the imp starts or wakes. If impd restarts, run the log command again.
