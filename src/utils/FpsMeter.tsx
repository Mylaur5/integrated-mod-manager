import { useEffect, useState } from "react";

// Dev-only frame counter. Counts requestAnimationFrame callbacks per second.
export default function FpsMeter() {
	const [fps, setFps] = useState(0);
	useEffect(() => {
		let frames = 0;
		let last = performance.now();
		let id = 0;
		const tick = (now: number) => {
			frames++;
			if (now - last >= 1000) {
				setFps(frames);
				frames = 0;
				last = now;
			}
			id = requestAnimationFrame(tick);
		};
		id = requestAnimationFrame(tick);
		return () => cancelAnimationFrame(id);
	}, []);
	return (
		<div className="fixed top-10 right-1 z-[9999] px-1 text-xs bg-black/70 text-green-400 pointer-events-none">
			{fps} FPS
		</div>
	);
}
