import { Runtime } from "foldkit";
import "../world/element.ts";
import { init, Message, Model, subscriptions, update, view } from "./main.ts";

Runtime.run(
	Runtime.makeApplication({
		Model,
		init,
		update,
		view,
		subscriptions,
		container: document.getElementById("root"),
		routing: { onUrlRequest: (request) => Message.ClickedLink({ request }), onUrlChange: (url) => Message.ChangedUrl({ url }) },
	}),
);
