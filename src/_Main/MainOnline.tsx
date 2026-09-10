import { apiClient } from "@/utils/api";
import {
	ANIMATIONS,
	GAME,
	ONLINE_DATA,
	ONLINE_PATH,
	ONLINE_SELECTED,
	ONLINE_SORT,
	ONLINE_TYPE,
	RIGHT_SLIDEOVER_OPEN,
	SETTINGS,
	TEXT_DATA,
	TYPES,
} from "@/utils/vars";
import { useAtom, useAtomValue, useSetAtom } from "jotai";
import { AnimatePresence, motion } from "motion/react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import CardOnline from "./components/CardOnline";

import Carousel from "./components/Carousel";
import { preventContextMenu } from "@/utils/utils";
import { LoaderIcon } from "lucide-react";
import { OnlineMod } from "@/utils/types";
import { error, info } from "@/lib/logger";

const pageCount: Record<string, number> = {};
export function resetPageCounts() {
	Object.keys(pageCount).forEach((key) => {
		delete pageCount[key];
	});
}
function MainOnline() {
	const [initial, setInitial] = useState(true);
	const animations = useAtomValue(ANIMATIONS);
	const containerRef = useRef<HTMLDivElement | null>(null);
	const carouselRef = useRef<HTMLDivElement | null>(null);
	const maxRef = useRef(0);
	const prevLoadedRef = useRef(0);
	const [loadError, setLoadError] = useState("");
	const nsfw = useAtomValue(SETTINGS).global.online.nsfw;
	const textData = useAtomValue(TEXT_DATA);
	const [onlineData, setOnlineData] = useAtom(ONLINE_DATA);
	const onlineType = useAtomValue(ONLINE_TYPE);
	const onlinePath = useAtomValue(ONLINE_PATH);
	const onlineSort = useAtomValue(ONLINE_SORT);
	const setRightSlideOverOpen = useSetAtom(RIGHT_SLIDEOVER_OPEN);
	const [_, setSelected] = useAtom(ONLINE_SELECTED);
	const types = useAtomValue(TYPES);
	const game = useAtomValue(GAME);
	const onModClick = useCallback(
		(e: React.MouseEvent<HTMLElement>, mod: OnlineMod) => {
			let targetTag = (e.target as HTMLElement).tagName.toLowerCase();
			if (targetTag !== "button") {
				setSelected(mod ? `${mod._sModelName}/${mod._idRow}` : "");
				setRightSlideOverOpen(true);
			}
		},
		[setSelected]
	);
	const nextPage = useCallback(async (url: string, onlinePath: string) => {
		const res = await fetch(url);
		if (!res.ok) throw new Error(`Request failed with ${res.status}`);
		const data = await res.json();
		setOnlineData((prev) => {
			const existing = (prev[onlinePath] as OnlineMod[]) || [];
			// Pages overlap when new mods are posted between requests; skip records already listed
			// (same key as the card grid: model name + id).
			const seen = new Set(existing.map((m) => `${m._sModelName}-${m._idRow}`));
			const added = (data._aRecords as OnlineMod[]).filter((m) => !seen.has(`${m._sModelName}-${m._idRow}`));
			return {
				...prev,
				[onlinePath]: [...existing, ...added],
			};
		});
		loadingRef.current = false;
	}, []);
	const loadingRef = useRef(false);

	const checkLoadMore = useCallback(async () => {
		if (!containerRef.current || loadingRef.current) return;

		const container = containerRef.current;
		const { scrollTop, scrollHeight, clientHeight } = container;

		// Check if we're near the bottom (within 100px)
		if (scrollHeight - scrollTop - clientHeight < 100) {
			loadingRef.current = true;
			pageCount[onlinePath] =
				pageCount[onlinePath] ||
				Math.max(1, Math.ceil((((onlineData[onlinePath] as OnlineMod[]) || []).length || 15) / 15));
			const nextPageNumber = pageCount[onlinePath] + 1;
			if (maxRef.current > 0 && nextPageNumber - 1 > maxRef.current) {
				loadingRef.current = false;
				return;
			}
			prevLoadedRef.current = (nextPageNumber - 1) * 15;
			try {
				if (onlinePath.startsWith("home")) {
					await nextPage(apiClient.home({ page: nextPageNumber, type: onlineType }), onlinePath);
				} else if (onlinePath.startsWith("Skins") || onlinePath.startsWith("Other") || onlinePath.startsWith("UI")) {
					let cat = onlinePath.split("&_sort=")[0];
					await nextPage(apiClient.category({ cat, sort: onlineSort, page: nextPageNumber }), onlinePath);
				} else if (onlinePath.startsWith("search/")) {
					let term = onlinePath.replace("search/", "").split("&_type=")[0];
					if (term.trim().length == 0) return;
					await nextPage(apiClient.search({ term, type: onlineType, page: nextPageNumber }), onlinePath);
				}
				pageCount[onlinePath] = nextPageNumber;
				setLoadError("");
			} catch (err) {
				error("[IMM] Failed to load next online page:", err);
				setLoadError(textData._Main._components._Updater.Error || "Failed to load online data.");
			} finally {
				loadingRef.current = false;
			}
		}
	}, [onlinePath, onlineType, onlineSort, textData]);

	const scrollTimeoutRef = useRef<number | null>(null);
	// const scrollIntervalRef = useRef<NodeJS.Timeout | null>(null);
	const handleScroll = useCallback(() => {
		if (initial) {
			setInitial(false);
		}
		if (scrollTimeoutRef.current) {
			clearTimeout(scrollTimeoutRef.current);
		}

		scrollTimeoutRef.current = setTimeout(() => {
			checkLoadMore();
		}, 50);
	}, [checkLoadMore, initial]);
	async function initialLoad(url: string, onlinePath: string, controller: AbortController) {
		fetch(url, { signal: controller.signal })
			.then((res) => {
				if (!res.ok) throw new Error(`Request failed with ${res.status}`);
				return res.json();
			})
			.then((data) => {
				if (controller.signal.aborted) return;
				maxRef.current = data._aMetadata._nRecordCount / (data?._aMetadata?._nPerPage || 15);
				setOnlineData((prev) => {
					return {
						...prev,
						[onlinePath]: data._aRecords,
					};
				});
				setTimeout(() => {
					checkLoadMore();
				}, 100);
				loadingRef.current = false;
				setLoadError("");
			})
			.catch((err) => {
				if (controller.signal.aborted) return;
				error("[IMM] Failed to load online data:", err);
				setLoadError(textData._Main._components._Updater.Error || "Failed to load online data.");
				loadingRef.current = false;
			});
	}
	useEffect(() => {
		const controller = new AbortController();
		if (containerRef.current) {
			containerRef.current.scrollTo({ top: 0 });
		}
		prevLoadedRef.current = 0;
		maxRef.current = 0;
		setLoadError("");
		setInitial(true);
		//info("fetching1", onlineData,onlinePath);
		//info("fetching2");
		//info("fetching3");
		//info("fetching", onlinePath, types);
		if (!onlineData[onlinePath]) {
			info("fetching", onlinePath);
			pageCount[onlinePath] = 1;
			loadingRef.current = true;
			if (onlinePath.startsWith("home")) {
				fetch(apiClient.banner(), { signal: controller.signal }).then((res) => {
					if (!res.ok) throw new Error(`Request failed with ${res.status}`);
					return res.json().then((data) => {
						if (controller.signal.aborted) return;
						setOnlineData((prev) => {
							return {
								...prev,
								banner: data || [],
							};
						});
					});
				}).catch((err) => {
					if (controller.signal.aborted) return;
					error("[IMM] Failed to load online banner:", err);
				});
				initialLoad(apiClient.home({ type: onlineType }), onlinePath, controller);
			} else if (types.some((t) => onlinePath.startsWith(t._sName) || onlinePath.startsWith("Skins"))) {
				initialLoad(
					apiClient.category({ cat: onlinePath.split("&_sort=")[0], sort: onlineSort, page: 1 }),
					onlinePath,
					controller
				);
			} else if (onlinePath.startsWith("search/")) {
				let term = onlinePath.replace("search/", "").split("&_type=")[0];
				if (term.trim().length > 0)
					initialLoad(apiClient.search({ term, type: onlineType, page: 1 }), onlinePath, controller);
				else loadingRef.current = false;
			}
		} else {
			const cached = (onlineData[onlinePath] as OnlineMod[]) || [];
			pageCount[onlinePath] = Math.max(1, Math.ceil(cached.length / 15));
			prevLoadedRef.current = Math.max(0, (pageCount[onlinePath] - 1) * 15);
			loadingRef.current = false;
		}
		return () => {
			controller.abort();
		};
	}, [onlinePath, onlineType, game, types, textData]);

	// Memoize the current timestamp to avoid recalculation on every render
	const now = useMemo(() => Date.now() / 1000, [onlinePath]);
	// Memoize filtered banner data
	const filteredBannerData = useMemo(() => {
		if (!onlineData?.banner) return [];
		return (onlineData.banner as OnlineMod[]).filter(
			(item) => (item._sModelName == "Mod" || onlineType == "") && (nsfw || item._sInitialVisibility != "hide")
		);
	}, [onlineData?.banner, onlineType, nsfw]);

	// Memoize filtered online data
	const filteredOnlineData = useMemo(() => {
		if (!onlineData[onlinePath]) return [];
		return (onlineData[onlinePath] as OnlineMod[]).filter((item) => nsfw || item._sInitialVisibility != "hide");
	}, [onlineData, onlinePath, nsfw]);
	// Memoize animation variants to prevent recreation on every render
	const animationVariants = useMemo(
		() => (!animations ? {
			hidden: { opacity: 1, y: 0 },
			visible: { opacity: 1, y: 0 },
			exit: { opacity: 1, y: 0 },
		} : {
			hidden: { opacity: initial ? 0 : 1, y: 20 },
			visible: { opacity: 1, y: 0 },
			exit: { opacity: initial ? 0 : 1, y: -20 },
		}),
		[initial, animations]
	);

	// Memoize transition config
	const transitionConfig = useCallback(
		(index: number) => (!animations ? {
			duration: 0,
			delay: 0,
		} : {
			duration: 0.25,
			ease: "easeOut" as const,
			delay: initial ? Math.min(0.02 * Math.max(0, index), 0.2) : 0,
		}),
		[initial, animations]
	);

	//info(selected);
	return (
		<div
			ref={containerRef}
			onScroll={handleScroll}
			className="flex flex-col items-center h-full min-w-full overflow-x-hidden overflow-y-auto duration-300"
		>
			<div className="flex items-center justify-center h-auto min-w-full" ref={carouselRef}>
				<AnimatePresence mode="popLayout">
					{onlinePath.startsWith("home") && filteredBannerData.length > 0 && (
						<motion.div
							key={"banner"}
							initial={{ opacity: 0, y: 20 }}
							animate={{ opacity: 1, y: 0 }}
							exit={{ opacity: 0, y: 0 }}
							transition={transitionConfig(0)}
							className="aspect-video w-full max-w-175 duration-300 transition-[max-width] xl:max-w-3xl mb-4"
							
						>
							<Carousel data={filteredBannerData || []} blur={nsfw == 1} onModClick={onModClick} />
						</motion.div>
					)}
				</AnimatePresence>
			</div>

			<AnimatePresence mode="popLayout">
				{loadError && <div className="text-destructive text-xs py-2">{loadError}</div>}
				<motion.div
					className="min-h-fit card-grid card-grid-online grid justify-center w-full py-4"
					key={"content" + onlinePath}
					initial={{ opacity: 0 }}
					animate={{ opacity: 1 }}
					exit={{ opacity: 0 }}
					transition={transitionConfig(0)}
				>
					{filteredOnlineData.map((item, index) => {
						return (
							<motion.div
								key={`${item._sModelName}-${item._idRow}`}
								variants={animationVariants}
								initial="hidden"
								animate="visible"
								exit="exit"
								transition={transitionConfig(index - prevLoadedRef.current || 0)}
								onMouseUp={(e) => onModClick(e, item)}
								onContextMenu={preventContextMenu}
							>
								<CardOnline {...item} now={now} blur={nsfw == 1} show={textData._Main._components._Filter.Show} />
							</motion.div>
						);
					})}
				</motion.div>
				{(loadingRef.current || pageCount[onlinePath] < maxRef.current) && (
					<motion.div
						className="min-w-8 min-h-8 flex justify-center my-2"
						initial={{ opacity: 0 }}
						animate={{ opacity: 1 }}
						exit={{ opacity: 0 }}
						key={"loader"}
						transition={transitionConfig(0)}
					>
						<LoaderIcon className="min-w-8 min-h-8 animate-spin text-accent " />
					</motion.div>
				)}
			</AnimatePresence>
		</div>
	);
}

export default MainOnline;
