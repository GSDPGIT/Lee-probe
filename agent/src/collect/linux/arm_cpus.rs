//! Compact ARM MIDR (`CPU implementer` / `CPU part`) decoder for `/proc/cpuinfo`.

struct ArmVendor {
    code: u32,
    fallback: &'static str,
    cores: &'static [(u32, &'static str)],
}

const ARM_CATALOG: &[ArmVendor] = &[
    ArmVendor {
        code: 0x41,
        fallback: "ARM",
        cores: &[
            (0xd02, "Cortex-A34"), (0xd03, "Cortex-A53"), (0xd04, "Cortex-A35"),
            (0xd05, "Cortex-A55"), (0xd06, "Cortex-A65"), (0xd07, "Cortex-A57"),
            (0xd08, "Cortex-A72"), (0xd09, "Cortex-A73"), (0xd0a, "Cortex-A75"),
            (0xd0b, "Cortex-A76"), (0xd0c, "Neoverse-N1"), (0xd0d, "Cortex-A77"),
            (0xd0e, "Cortex-A76AE"), (0xd40, "Neoverse-V1"), (0xd41, "Cortex-A78"),
            (0xd42, "Cortex-A78AE"), (0xd43, "Cortex-A65AE"), (0xd44, "Cortex-X1"),
            (0xd46, "Cortex-A510"), (0xd47, "Cortex-A710"), (0xd48, "Cortex-X2"),
            (0xd49, "Neoverse-N2"), (0xd4a, "Neoverse-E1"), (0xd4b, "Cortex-A78C"),
            (0xd4c, "Cortex-X1C"), (0xd4d, "Cortex-A715"), (0xd4e, "Cortex-X3"),
            (0xd4f, "Neoverse-V2"), (0xd80, "Cortex-A520"), (0xd81, "Cortex-A720"),
            (0xd82, "Cortex-X4"), (0xd83, "Neoverse-V3AE"), (0xd84, "Neoverse-V3"),
            (0xd85, "Cortex-X925"), (0xd87, "Cortex-A725"), (0xd88, "Cortex-A520AE"),
            (0xd89, "Cortex-A720AE"), (0xd8a, "C1-Nano"), (0xd8b, "C1-Pro"),
            (0xd8c, "C1-Ultra"), (0xd8e, "Neoverse-N3"), (0xd8f, "Cortex-A320"),
            (0xd90, "C1-Premium"),
        ],
    },
    ArmVendor { code: 0x42, fallback: "Broadcom", cores: &[(0x100, "Brahma-B53"), (0x516, "ThunderX2")] },
    ArmVendor {
        code: 0x43,
        fallback: "Cavium",
        cores: &[
            (0x0a0, "ThunderX"), (0x0a1, "ThunderX-88XX"), (0x0a2, "ThunderX-81XX"),
            (0x0a3, "ThunderX-83XX"), (0x0af, "ThunderX2-99xx"), (0x0b0, "OcteonTX2"),
            (0x0b1, "OcteonTX2-98XX"), (0x0b2, "OcteonTX2-96XX"), (0x0b3, "OcteonTX2-95XX"),
            (0x0b4, "OcteonTX2-95XXN"), (0x0b5, "OcteonTX2-95XXMM"),
            (0x0b6, "OcteonTX2-95XXO"), (0x0b8, "ThunderX3-T110"),
        ],
    },
    ArmVendor { code: 0x46, fallback: "FUJITSU", cores: &[(0x001, "A64FX"), (0x003, "MONAKA")] },
    ArmVendor {
        code: 0x48,
        fallback: "HiSilicon",
        cores: &[
            (0xd01, "Kunpeng-920"), (0xd02, "Kunpeng-920"), (0xd03, "Kunpeng-920"),
            (0xd06, "Kunpeng-950"), (0xd22, "Kunpeng-920"), (0xd40, "Cortex-A76"),
            (0xd41, "Cortex-A77"),
        ],
    },
    ArmVendor {
        code: 0x4e,
        fallback: "NVIDIA",
        cores: &[(0x000, "Denver"), (0x003, "Denver-2"), (0x004, "Carmel"), (0x010, "Olympus")],
    },
    ArmVendor { code: 0x50, fallback: "APM", cores: &[(0x000, "X-Gene")] },
    ArmVendor {
        code: 0x51,
        fallback: "Qualcomm",
        cores: &[
            (0x001, "Oryon"), (0x002, "Oryon-2"), (0x201, "Kryo"), (0x205, "Kryo"),
            (0x211, "Kryo"), (0x800, "Falkor-V1/Kryo"), (0x801, "Kryo-V2"),
            (0x802, "Kryo-3XX-Gold"), (0x803, "Kryo-3XX-Silver"), (0x804, "Kryo-4XX-Gold"),
            (0x805, "Kryo-4XX-Silver"), (0xc00, "Falkor"), (0xc01, "Saphira"),
        ],
    },
    ArmVendor {
        code: 0x53,
        fallback: "Samsung",
        cores: &[(0x001, "exynos-m1"), (0x002, "exynos-m3"), (0x003, "exynos-m4"), (0x004, "exynos-m5")],
    },
    ArmVendor {
        code: 0x61,
        fallback: "Apple",
        cores: &[
            (0x022, "Icestorm-M1"), (0x023, "Firestorm-M1"), (0x024, "Icestorm-M1-Pro"),
            (0x025, "Firestorm-M1-Pro"), (0x028, "Icestorm-M1-Max"), (0x029, "Firestorm-M1-Max"),
            (0x032, "Blizzard-M2"), (0x033, "Avalanche-M2"), (0x034, "Blizzard-M2-Pro"),
            (0x035, "Avalanche-M2-Pro"), (0x038, "Blizzard-M2-Max"), (0x039, "Avalanche-M2-Max"),
        ],
    },
    ArmVendor { code: 0x6d, fallback: "Microsoft", cores: &[(0xd49, "Azure-Cobalt-100")] },
    ArmVendor {
        code: 0x70,
        fallback: "Phytium",
        cores: &[
            (0x303, "FTC310"), (0x660, "FTC660"), (0x661, "FTC661"), (0x662, "FTC662"),
            (0x663, "FTC663"), (0x664, "FTC664"), (0x862, "FTC862"),
        ],
    },
    ArmVendor { code: 0xc0, fallback: "Ampere", cores: &[(0xac3, "Ampere-1"), (0xac4, "Ampere-1a")] },
];

fn parse_hex_field(raw: &str) -> Option<u32> {
    let trimmed = raw.trim();
    let digits = trimmed.strip_prefix("0x").or_else(|| trimmed.strip_prefix("0X")).unwrap_or(trimmed);
    u32::from_str_radix(digits, 16).ok()
}

pub(super) fn decode_arm_cpu(cpuinfo_text: &str) -> Option<String> {
    let mut active_vendor: Option<&ArmVendor> = None;
    let mut discovered: Vec<&'static str> = Vec::new();
    for line in cpuinfo_text.lines() {
        let Some((lhs, rhs)) = line.split_once(':') else { continue };
        match lhs.trim() {
            "CPU implementer" => {
                active_vendor = parse_hex_field(rhs)
                    .and_then(|code| ARM_CATALOG.iter().find(|entry| entry.code == code));
            }
            "CPU part" => {
                let Some(vendor) = active_vendor else { continue };
                let part_id = parse_hex_field(rhs);
                let label = vendor
                    .cores
                    .iter()
                    .find(|(code, _)| Some(*code) == part_id)
                    .map_or(vendor.fallback, |(_, name)| *name);
                if !discovered.contains(&label) {
                    discovered.push(label);
                }
            }
            _ => {}
        }
    }
    (!discovered.is_empty()).then(|| discovered.join("/"))
}
