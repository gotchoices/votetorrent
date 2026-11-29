/**
 * The screen-on hold is counted: it stays on while any holder holds it, so a QR screen closing does not
 * cancel the Settings "Keep screen on" choice (the native module alone would).
 */
import React from "react";
import renderer from "react-test-renderer";
import { holdScreenAwake, screenAwakeHolders, useKeepAwake } from "../keep-awake";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const native = require("../../../__mocks__/@sayem314/react-native-keep-awake.js");

function Holder({ active = true }: { active?: boolean }) {
	useKeepAwake(active);
	return null;
}

beforeEach(() => native.__resetKeepAwakeMock());

describe("keep-awake", () => {
	it("activates once for the first holder and deactivates only when the last one releases", () => {
		const a = holdScreenAwake();
		const b = holdScreenAwake();
		expect(native.activateKeepAwake).toHaveBeenCalledTimes(1);
		a();
		a();
		expect(native.deactivateKeepAwake).not.toHaveBeenCalled();
		expect(screenAwakeHolders()).toBe(1);
		b();
		expect(native.deactivateKeepAwake).toHaveBeenCalledTimes(1);
		expect(screenAwakeHolders()).toBe(0);
	});

	it("the setting keeps the screen on when a QR screen that also held it closes", () => {
		let setting!: renderer.ReactTestRenderer;
		let qr!: renderer.ReactTestRenderer;
		renderer.act(() => {
			setting = renderer.create(<Holder />);
		});
		renderer.act(() => {
			qr = renderer.create(<Holder />);
		});
		renderer.act(() => qr.unmount());
		expect(native.deactivateKeepAwake).not.toHaveBeenCalled();
		renderer.act(() => setting.unmount());
		expect(native.deactivateKeepAwake).toHaveBeenCalledTimes(1);
	});

	it("an inactive holder holds nothing, and turning it on holds the screen", () => {
		let tr!: renderer.ReactTestRenderer;
		renderer.act(() => {
			tr = renderer.create(<Holder active={false} />);
		});
		expect(native.activateKeepAwake).not.toHaveBeenCalled();
		renderer.act(() => tr.update(<Holder active />));
		expect(native.activateKeepAwake).toHaveBeenCalledTimes(1);
		renderer.act(() => tr.update(<Holder active={false} />));
		expect(native.deactivateKeepAwake).toHaveBeenCalledTimes(1);
	});
});
