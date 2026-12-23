import clsx from 'clsx';
import React, { useState } from 'react';

interface AnnotationToolButtonProps {
  showTooltip: boolean;
  tooltipText: string;
  preserveSelection?: boolean;
  disabled?: boolean;
  Icon: React.ElementType;
  onClick: () => void;
}

const AnnotationToolButton: React.FC<AnnotationToolButtonProps> = ({
  showTooltip,
  tooltipText,
  preserveSelection,
  disabled,
  Icon,
  onClick,
}) => {
  const [buttonClicked, setButtonClicked] = useState(false);
  const handleClick = () => {
    setButtonClicked(true);
    onClick();
  };
  return (
    <div
      className='shrink-0 lg:tooltip lg:tooltip-bottom'
      title={!buttonClicked && showTooltip ? tooltipText : undefined}
    >
      <button
        onPointerDown={preserveSelection ? event => event.preventDefault() : undefined}
        onClick={handleClick}
        aria-label={tooltipText}
        className={clsx(
          'flex min-h-8 items-center justify-center',
          'h-8 w-8 p-0',
          disabled
            ? 'cursor-not-allowed opacity-50'
            : 'not-eink:hover:bg-base-200 eink:hover:border rounded-md',
        )}
        disabled={disabled}
      >
        <Icon aria-hidden />
      </button>
    </div>
  );
};

export default AnnotationToolButton;
