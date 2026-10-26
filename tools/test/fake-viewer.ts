const [port, mode, pidFile] = Bun.argv.slice(2);

const SETTINGS = { lowres: { tileSize: [500, 500] }, startPos: [900, 115] };

if (mode === "hang") {
	await Bun.write(pidFile ?? "", String(process.pid));
	await Bun.sleep(120_000);
}

/** One set, `lamo`, whose arena map the old server served at `/map/` and the new at `/maps/arena/`, and whose task map only the new serves. */
const MAPS = ["/api/sets/lamo/map/", "/api/sets/lamo/maps/arena/", "/api/sets/lamo/maps/task/"];

const answer = (path: string): Response => {
	if (mode === "500") return new Response("boom", { status: 500 });

	if (path === "/api/sets") return Response.json(["lamo"]);

	const file = MAPS.flatMap((prefix) => (path.startsWith(prefix) ? [path.slice(prefix.length)] : []))[0];

	if (file === "settings.json") return Response.json(SETTINGS);

	if (file === "tiles/1/x1/z0.png") return new Response(mode, { headers: { "content-type": "image/png" } });

	if (path.startsWith("/api/sets/")) return new Response("none", { status: 404 });

	return Response.json([]);
};

Bun.serve({ port: Number(port), hostname: "127.0.0.1", fetch: (request) => answer(new URL(request.url).pathname) });
