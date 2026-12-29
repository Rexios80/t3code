import { WRAPPED_START as START } from "@t3tools/client-runtime/state/wrapped";
import { View } from "react-native";
import Svg, { Defs, G, LinearGradient, Mask, Path, Rect, Stop } from "react-native-svg";

const R5_WORDMARK_PATH =
  "M29.977 56.000L17.876 33.774L13.288 33.774L13.288 56.000L0.000 56.000L0.000 0.000L21.356 0.000Q25.390 0.000 29.226 0.831Q33.062 1.661 36.107 3.638Q39.153 5.616 40.972 8.859Q42.791 12.102 42.791 16.927Q42.791 22.621 39.706 26.497Q36.621 30.373 31.164 32.034L45.797 56.000ZM29.424 17.164Q29.424 15.186 28.593 13.960Q27.763 12.734 26.458 12.062Q25.153 11.390 23.531 11.153Q21.910 10.915 20.407 10.915L13.209 10.915L13.209 23.966L19.616 23.966Q21.277 23.966 23.017 23.689Q24.757 23.412 26.181 22.701Q27.605 21.989 28.514 20.644Q29.424 19.299 29.424 17.164ZM93.867 37.492Q93.867 42.633 92.047 46.390Q90.228 50.147 87.183 52.599Q84.138 55.051 80.262 56.277Q76.386 57.503 72.273 57.503Q68.477 57.503 65.036 56.514Q61.595 55.525 58.788 53.706Q55.980 51.887 53.963 49.237Q51.946 46.588 50.997 43.266L63.098 39.548Q63.968 42.475 66.381 44.373Q68.793 46.271 72.115 46.271Q75.516 46.271 78.008 44.215Q80.499 42.158 80.499 38.124Q80.499 35.672 79.471 34.011Q78.443 32.350 76.821 31.362Q75.200 30.373 73.144 29.977Q71.087 29.582 69.031 29.582Q66.025 29.582 62.189 30.254Q58.353 30.927 55.347 32.034L56.692 0.000L91.019 0.000L91.019 11.390L68.477 11.390L68.002 20.249Q69.268 19.932 70.810 19.814Q72.353 19.695 73.618 19.695Q77.810 19.695 81.528 20.802Q85.245 21.910 87.974 24.164Q90.703 26.418 92.285 29.740Q93.867 33.062 93.867 37.492Z";

/** The R5 on its own reflection. */
export function T3Reflection({ width }: { readonly width: number }) {
  const mark = Math.min(300, Math.round(width * 0.74));
  const height = Math.round((mark * 57.5028) / 93.8667);
  const depth = Math.round(height * 0.86);
  return (
    <View>
      <View style={{ paddingHorizontal: 24 }}>
        <Svg width={mark} height={height} viewBox="0 0 93.8667 57.5028">
          <Path d={R5_WORDMARK_PATH} fill={START.accent} />
        </Svg>
      </View>
      <View
        style={{
          borderTopWidth: 3,
          borderTopColor: START.accent,
          experimental_backgroundImage: `linear-gradient(${START.water}, ${START.bg} 85%)`,
          paddingHorizontal: 24,
          height: depth,
          overflow: "hidden",
        }}
      >
        <Svg width={mark} height={height} viewBox="0 0 93.8667 57.5028">
          <Defs>
            <LinearGradient id="depth" x1="0" y1="0" x2="0" y2="1">
              <Stop offset="0" stopColor="#fff" stopOpacity="0.42" />
              <Stop offset="0.72" stopColor="#fff" stopOpacity="0" />
            </LinearGradient>
            <Mask id="fade">
              <Rect x="0" y="0" width="94" height="58" fill="url(#depth)" />
            </Mask>
          </Defs>
          <G mask="url(#fade)">
            <Path
              d={R5_WORDMARK_PATH}
              fill={START.accent}
              transform="translate(0, 57.5028) scale(1, -1)"
            />
          </G>
        </Svg>
      </View>
    </View>
  );
}
