// Records every processLine and processOutput event to options.out, one JSON object per line.
import { appendFileSync } from "node:fs";

export default {
	name: "record-output",
	register(ctx, options) {
		for (const type of ["processLine", "processOutput"]) {
			ctx.on(type, (event) => {
				const record =
					type === "processOutput"
						? { ...event, chunk: event.chunk.toString() }
						: event;
				appendFileSync(options.out, `${JSON.stringify(record)}\n`);
			});
		}
	},
};
