import { linkableUrl } from "./api.js";

/** A process's configured `url`: a link that opens it in a new tab, shown without its scheme, or
 *  plain text when it isn't a web address. Nothing when there's no url. */
export function ProcessUrl({ url }: { url: string | undefined }) {
	if (url === undefined) return null;
	const href = linkableUrl(url);
	if (href === undefined) return <span class="process-url">{url}</span>;
	const { host, pathname, search } = new URL(href);
	return (
		<a
			class="process-url"
			href={href}
			target="_blank"
			rel="noopener noreferrer"
		>
			{`${host}${pathname === "/" ? "" : pathname}${search}`}
		</a>
	);
}
