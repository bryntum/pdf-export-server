# Docker

Export server can be run as a Docker container. See `Dockerfile` and `docker-compose.yml` in the server directory.

The image is built in stages. Dependencies are installed and the tests are run in a build stage, the published
image has only what the server needs to run: Debian with Chromium and fonts, the `node` binary, the server and
its production dependencies. It has no npm, yarn, compilers, development dependencies or tests. If you extend
the image and need npm, copy it from the official Node.js image of the same version:

```dockerfile
FROM bryntum/pdf-export-server
USER root
COPY --from=node:24-trixie-slim /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/npm
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm
USER pptruser
```

## Starting container
To start Docker container run this in the export server root directory:

```shell
docker-compose up -d --build
```

Docker container will expose ports 8080 and 8081 for HTTP and HTTPS connections respectively.

## Accessing log

Server keeps an info log (see above for configuring server log level) in its local directory. It can be accessed
as follows:

```
pdf-export-server$ docker exec bryntum_pdfexport_server sh -c "cat log/export-server*"
2020-06-22 info: Access-Control-Allow-Origin: *
2020-06-22 info: Http server started on port 8080
2020-06-22 info: Https server started on port 8081
2020-06-22 info: POST request ...
2020-06-22 info: [Queue@...] Added 1 to the queue, current length is 1
2020-06-22 info: [Queue@...] Queue is running
2020-06-22 info: [Queue@...] Queue is stopped
2020-06-22 info: POST request ... succeeded
2020-06-22 info: [Queue@...] All workers destroyed, queue is empty
```

## Configuring demo

Using the Docker image has certain constraints. By default, server doesn't have any resources (fonts, styles, etc) and it
is a separate machine with own network, so:

1. URL of the exported page has to be accessible from the Docker container.
2. Docker container has to be allowed to load resources, by setting CORS headers on the web server

See [architecture guide](architecture.md) for more info.

```javascript
new Grid({
    features : {
        pdfExport : {
            // Assuming Docker is running locally
            exportServer            : 'http://localhost:8080/',
            // Docker has to access external/global address of the exported page
            // Web server has to provide `Access-Control-Allow-Origin: *` header for the resources
            translateURLsToAbsolute : 'http://external-address:80/'
        }
    }
})
```
