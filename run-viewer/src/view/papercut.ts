import type { Html, HtmlBuilder } from "foldkit/html";
import type { Papercut } from "../wire.ts";

/** One report with its decision. `when` is its time as markup: a link to the moment in its run, or a time that seeks there; `extra` goes under the decision. */
export const papercutView = <Message>(h: HtmlBuilder<Message>, item: Papercut, when: Html, extra: ReadonlyArray<Html> = []): Html => {
	const field = (name: string, text: string | null): ReadonlyArray<Html> => (text ? [h.div([h.Class("field")], [h.span([h.Class("lbl")], [name]), text])] : []);
	const decision = item.decision;

	return h.keyed("article")(
		item.id,
		[h.Class("cut")],
		[
			h.div([h.Class("head")], [when, h.span([h.Class("run")], [item.run])]),
			h.h3([], [item.summary]),
			...field("expected", item.expected),
			...field("happened", item.happened),
			...field("reproduce", item.reproduce),
			decision === null
				? h.div([h.Class("decision undecided")], ["no decision yet"])
				: h.div(
						[h.Class(`decision ${decision.decision}`)],
						[
							h.b([], [decision.decision]),
							...(decision.commit === null ? [] : [" ", h.span([h.Class("commit")], [decision.commit])]),
							` ${decision.reason}`,
							h.div([h.Class("evidence")], [decision.evidence]),
						],
					),
			...extra,
		],
	);
};
