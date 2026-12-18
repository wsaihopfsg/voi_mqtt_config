/* Complete VOI1000/1100 Parameter Metadata (ported from CommandDefinitions.cs) */

window.VOI_PARAMS = {
  symbologies: {
    "1d": [
      { id: "128", name: "Code 128", ena: "ENA", defEna: "1", min: ["MIN", 1, 1, 127], max: ["MAX", 48, 1, 127] },
      { id: "EA8", name: "EAN-8", ena: "ENA", defEna: "1" },
      { id: "E13", name: "EAN-13", ena: "ENA", defEna: "1" },
      { id: "UPE", name: "UPC-E0", ena: "EN0", defEna: "1" },
      { id: "UPA", name: "UPC-A", ena: "ENA", defEna: "1" },
      { id: "I25", name: "Interleaved 2 of 5", ena: "ENA", defEna: "1", min: ["MIN", 6, 2, 127], max: ["MAX", 80, 2, 127] },
      { id: "M25", name: "Matrix 2 of 5", ena: "ENA", defEna: "1", min: ["MIN", 6, 1, 127], max: ["MAX", 80, 1, 127] },
      { id: "C39", name: "Code 39", ena: "ENA", defEna: "1", min: ["MIN", 1, 1, 127], max: ["MAX", 48, 1, 127] },
      { id: "CBA", name: "Codabar", ena: "ENA", defEna: "1", min: ["MIN", 2, 1, 127], max: ["MAX", 60, 1, 127] },
      { id: "C93", name: "Code 93", ena: "ENA", defEna: "0", min: ["MIN", 1, 1, 127], max: ["MAX", 48, 1, 127] },
      { id: "CHP", name: "China Post 25", ena: "ENA", defEna: "0", min: ["MIN", 1, 1, 127], max: ["MAX", 48, 1, 127] },
      { id: "GS1", name: "GS1-128", ena: "ENA", defEna: "1", min: ["MIN", 1, 1, 127], max: ["MAX", 48, 1, 127] },
      { id: "RSS", name: "GS1 Databar (RSS)", ena: "ENA", defEna: "1", flags: [{ attr: "TAI", label: "Transmit AI", def: "1" }] },
      { id: "CPT", name: "GS1 Composite", ena: "ENA", defEna: "0", flags: [{ attr: "UPC", label: "UPC/EAN Composite", def: "0" }] },
      { id: "C11", name: "Code 11", ena: "ENA", defEna: "0", min: ["MIN", 4, 1, 127], max: ["MAX", 48, 1, 127] },
      { id: "ISB", name: "ISBN", ena: "ENA", defEna: "0", flags: [{ attr: "T10", label: "ISBN-10 Format", def: "1" }] },
      { id: "L25", name: "Industrial 25", ena: "ENA", defEna: "0", min: ["MIN", 6, 1, 127], max: ["MAX", 48, 1, 127] },
      { id: "S25", name: "Standard 25", ena: "ENA", defEna: "0", min: ["MIN", 6, 1, 127], max: ["MAX", 48, 1, 127] },
      { id: "PLY", name: "Plessey", ena: "ENA", defEna: "0", min: ["MIN", 4, 1, 127], max: ["MAX", 48, 1, 127] },
      { id: "MSI", name: "MSI-Plessey", ena: "ENA", defEna: "0", min: ["MIN", 4, 1, 127], max: ["MAX", 48, 1, 127] },
      { id: "AIM", name: "AIM 128", ena: "ENA", defEna: "0", min: ["MIN", 1, 1, 127], max: ["MAX", 48, 1, 127] },
      { id: "IBT", name: "ISBT 128", ena: "ENA", defEna: "0" },
      { id: "C49", name: "Code 49", ena: "ENA", defEna: "0", min: ["MIN", 1, 1, 127], max: ["MAX", 80, 1, 127] },
      { id: "16K", name: "Code 16K", ena: "ENA", defEna: "0", min: ["MIN", 1, 1, 127], max: ["MAX", 80, 1, 127] }
    ],
    "2d": [
      { id: "PDF", name: "PDF417", ena: "ENA", defEna: "1", min: ["MIN", 1, 1, 2710], max: ["MAX", 2710, 1, 2710],
        selects: [
          { attr: "DOU", label: "Twin Code", def: "0", options: [["0","Single Only"],["1","Twin Only"],["2","Both"]] },
          { attr: "INV", label: "Video Reverse", def: "0", options: [["0","Regular"],["1","Inverse"],["2","Both"]] }
        ]
      },
      { id: "MPD", name: "Micro PDF417", ena: "ENA", defEna: "0", min: ["MIN", 1, 1, 366], max: ["MAX", 366, 1, 366] },
      { id: "QRC", name: "QR Code", ena: "ENA", defEna: "1", min: ["MIN", 1, 1, 7089], max: ["MAX", 7089, 1, 7089],
        selects: [{ attr: "INV", label: "Video Reverse", def: "0", options: [["0","Regular"],["1","Inverse"],["2","Both"]] }],
        flags: [{ attr: "URL", label: "Website QR Only", def: "0" }]
      },
      { id: "MQR", name: "Micro QR", ena: "ENA", defEna: "1", min: ["MIN", 1, 1, 35], max: ["MAX", 35, 1, 35] },
      { id: "AZT", name: "Aztec", ena: "ENA", defEna: "0", min: ["MIN", 1, 1, 3832], max: ["MAX", 3832, 1, 3832],
        selects: [{ attr: "INV", label: "Video Reverse", def: "0", options: [["0","Regular"],["1","Inverse"],["2","Both"]] }]
      },
      { id: "DMC", name: "Data Matrix", ena: "ENA", defEna: "1", min: ["MIN", 1, 1, 3116], max: ["MAX", 3116, 1, 3116],
        selects: [
          { attr: "DOU", label: "Twin Code", def: "0", options: [["0","Single Only"],["1","Twin Only"],["2","Both"]] },
          { attr: "INV", label: "Video Reverse", def: "0", options: [["0","Regular"],["1","Inverse"],["2","Both"]] }
        ],
        flags: [{ attr: "REC", label: "Rectangular", def: "1" }]
      },
      { id: "MXC", name: "MaxiCode", ena: "ENA", defEna: "0", min: ["MIN", 1, 1, 150], max: ["MAX", 150, 1, 150] },
      { id: "CSC", name: "Chinese Sensible Code", ena: "ENA", defEna: "0", min: ["MIN", 1, 1, 7827], max: ["MAX", 7827, 1, 7827],
        selects: [
          { attr: "DOU", label: "Twin Code", def: "0", options: [["0","Single Only"],["1","Twin Only"],["2","Both"]] },
          { attr: "INV", label: "Video Reverse", def: "0", options: [["0","Regular"],["1","Inverse"],["2","Both"]] }
        ]
      },
      { id: "GMC", name: "GM Code", ena: "ENA", defEna: "0", min: ["MIN", 1, 1, 2751], max: ["MAX", 2751, 1, 2751] },
      { id: "ONE", name: "Code One", ena: "ENA", defEna: "0", min: ["MIN", 1, 1, 3550], max: ["MAX", 3550, 1, 3550] }
    ],
    "postal": [
      { id: "PNT", name: "USPS Postnet", ena: "ENA", defEna: "0" },
      { id: "ILG", name: "USPS Intelligent Mail", ena: "ENA", defEna: "0" },
      { id: "ROY", name: "Royal Mail", ena: "ENA", defEna: "0" },
      { id: "PLA", name: "USPS Planet", ena: "ENA", defEna: "0" },
      { id: "KIX", name: "KIX Post", ena: "ENA", defEna: "0" },
      { id: "APL", name: "Australian Postal", ena: "ENA", defEna: "0" },
      { id: "JPP", name: "Japan Post", ena: "ENA", defEna: "0" }
    ],
    "ocr": [
      { id: "IDC", name: "Chinese ID Card OCR", ena: "ENA", defEna: "0" },
      { id: "PAS", name: "Passport OCR", ena: "ENA", defEna: "0" },
      { id: "CTP", name: "China Travel Permit OCR", ena: "ENA", defEna: "0" }
    ]
  },

  dfmCommands: [
    { code: "F1", label: "F1 — Send all remaining + char", fields: [{ k: "hex1", label: "Append Hex (00=none)", def: "00" }] },
    { code: "F2", label: "F2 — Send N chars + char", fields: [{ k: "num", label: "Count", def: 1 }, { k: "hex1", label: "Append Hex", def: "00" }] },
    { code: "F3", label: "F3 — Send up to char + char", fields: [{ k: "hex1", label: "Stop Hex", def: "2D" }, { k: "hex2", label: "Append Hex", def: "00" }] },
    { code: "F4", label: "F4 — Send char N times", fields: [{ k: "hex1", label: "Char Hex", def: "20" }, { k: "num", label: "Repeat", def: 1 }] },
    { code: "E9", label: "E9 — Send all except last N", fields: [{ k: "num", label: "Omit Last", def: 1 }] },
    { code: "B3", label: "B3 — Insert symbology name", fields: [] },
    { code: "B4", label: "B4 — Insert barcode length", fields: [] },
    { code: "F5", label: "F5 — Move cursor forward N", fields: [{ k: "num", label: "Steps", def: 1 }] },
    { code: "F6", label: "F6 — Move cursor backward N", fields: [{ k: "num", label: "Steps", def: 1 }] },
    { code: "F7", label: "F7 — Move cursor to start", fields: [] },
    { code: "EA", label: "EA — Move cursor to end", fields: [] },
    { code: "B0", label: "B0 — Search forward for string", fields: [{ k: "str1", label: "Search String", def: "" }] },
    { code: "B1", label: "B1 — Search backward for string", fields: [{ k: "str1", label: "Search String", def: "" }] },
    { code: "E6", label: "E6 — Search forward non-matching char", fields: [{ k: "hex1", label: "Skip Hex", def: "30" }] },
    { code: "E7", label: "E7 — Search backward non-matching char", fields: [{ k: "hex1", label: "Skip Hex", def: "30" }] },
    { code: "F8", label: "F8 — Search forward for char", fields: [{ k: "hex1", label: "Target Hex", def: "2D" }] },
    { code: "F9", label: "F9 — Search backward for char", fields: [{ k: "hex1", label: "Target Hex", def: "2D" }] },
    { code: "FB", label: "FB — Suppress/remove char", fields: [{ k: "hex1", label: "Remove Hex", def: "2D" }] },
    { code: "E4", label: "E4 — Replace hex char pair", fields: [{ k: "hex1", label: "Old Hex", def: "2D" }, { k: "hex2", label: "New Hex", def: "5F" }] },
    { code: "BA", label: "BA — Replace string", fields: [{ k: "num", label: "Max (0=all)", def: 0 }, { k: "str1", label: "Find", def: "" }, { k: "str2", label: "Replace", def: "" }] }
  ],

  asciiControl: [
    ["00","NUL"],["01","SOH"],["02","STX"],["03","ETX"],["04","EOT"],["05","ENQ"],["06","ACK"],["07","BEL"],
    ["08","BS"],["09","TAB"],["0A","LF"],["0B","VT"],["0C","FF"],["0D","CR"],["0E","SO"],["0F","SI"],
    ["1B","ESC"],["20","SPACE"],["2A","*"],["2C",","],["2D","-"],["3B",";"],["7E","~"]
  ]
};
